import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { AppBackupOperation } from "../src/shared/appBackup";
import { AppBackupService } from "./services/appBackupService";
import { RestoreTransaction, createWorkDirectory } from "./services/restoreWorkspace";
import { SqlitePanelRepository } from "./storage/sqliteStore";
import { startPanelHarness } from "./testing/httpHarness";

/** What closing or killing the panel during a full restore leaves on disk, against the real entry point. */

const TOKEN = "data-operation-shutdown-token";

test("a desktop shutdown lets a running restore finish and refuses new data operations", async () => {
  let backupId = "";
  const panel = await startPanelHarness({
    env: { CBPANEL_SHELL: "desktop", CBPANEL_DESKTOP_TOKEN: TOKEN },
    prepareDataDir: async (dataDir) => {
      const repository = new SqlitePanelRepository({ dataDir });
      backupId = (await repository.createProfile({ name: "In Backup" })).id;
      // Enough files that the restore is still unpacking when the shutdown request arrives.
      await writeEnvironmentFiles(dataDir, backupId, 4_000);
      await backupService(dataDir, repository).exportToBackup({ outputPath: path.join(dataDir, "scene.cbpb") });
      const current = await repository.createProfile({ name: "Only Current" });
      await writeEnvironmentFiles(dataDir, current.id, 1);
      repository.close();
    },
  });
  const request = (route: string, body?: unknown) => fetch(`${panel.baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cbpanel-token": TOKEN },
    body: JSON.stringify(body ?? {}),
  });
  try {
    const started = await request("/api/app-backups/restore", { inputPath: path.join(panel.dataDir, "scene.cbpb") });
    assert.equal(started.status, 202);
    assert.equal(((await started.json()) as { operation: AppBackupOperation }).operation.type, "restore");

    const shutdown = await request("/api/desktop/shutdown");
    assert.equal(shutdown.status, 202);
    assert.ok(Number(shutdown.headers.get("x-cbpanel-shutdown-wait")) > 0, "the shell must be told to wait longer");
    const refused = await request("/api/environments", { name: "Too Late" });
    assert.equal(refused.status, 409);
    await refused.arrayBuffer();

    await waitUntilUnreachable(panel.baseUrl);
    const repository = new SqlitePanelRepository({ dataDir: panel.dataDir });
    try {
      assert.deepEqual((await repository.listEnvironments()).map((environment) => environment.id), [backupId]);
    } finally {
      repository.close();
    }
    assert.deepEqual(await fs.readdir(path.join(panel.dataDir, "browser-data")), [backupId]);
    assert.equal((await fs.readdir(path.join(panel.dataDir, "browser-data", backupId))).length, 4_000);
    assert.deepEqual(await fs.readdir(path.join(panel.dataDir, "backup-work")), []);
  } finally {
    await panel.dispose();
  }
});

test("an idle desktop shutdown does not ask the shell for extra time", async () => {
  const panel = await startPanelHarness({ env: { CBPANEL_SHELL: "desktop", CBPANEL_DESKTOP_TOKEN: TOKEN } });
  try {
    const response = await fetch(`${panel.baseUrl}/api/desktop/shutdown`, {
      method: "POST",
      headers: { "x-cbpanel-token": TOKEN },
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("x-cbpanel-shutdown-wait"), null);
    await waitUntilUnreachable(panel.baseUrl);
  } finally {
    await panel.dispose();
  }
});

test("startup undoes a restore that was killed while it replaced the directories", async () => {
  let id = "";
  const panel = await startPanelHarness({
    prepareDataDir: async (dataDir) => {
      const repository = new SqlitePanelRepository({ dataDir });
      id = (await repository.createProfile({ name: "Current" })).id;
      await writeEnvironmentFiles(dataDir, id, 1);
      const data = await repository.exportFullBackupData();
      const transaction = await RestoreTransaction.begin(
        await createWorkDirectory(path.join(dataDir, "backup-work"), "restore-"),
        {
          "browser-data": path.join(dataDir, "browser-data"),
          extensions: path.join(dataDir, "extensions"),
          "extension-artifacts": path.join(dataDir, "extension-artifacts"),
          "extension-acquisition-journal": path.join(dataDir, "extension-acquisition-journal"),
        },
        { ...data, profiles: [], environments: [] },
        (targetPath) => repository.writeSnapshot(targetPath),
      );
      await transaction.publishDirectory("browser-data");
      repository.close();
      assert.deepEqual(await fs.readdir(path.join(dataDir, "browser-data")), []);
    },
  });
  try {
    assert.equal((await panel.request("GET", `/api/environments/${id}`)).status, 200);
    assert.equal(await fs.readFile(path.join(panel.dataDir, "browser-data", id, "file-0"), "utf8"), "file 0");
  } finally {
    await panel.dispose();
  }
});

test("a failed rollback refuses every change until the restart that recovers the previous data", async () => {
  let id = "";
  // The journal cannot be removed after the commit, and the rollback then stops after the first directory.
  const faults = `
    import fs from "node:fs/promises";
    const { rm, rename } = fs;
    const fail = (code) => Promise.reject(Object.assign(new Error("fixture " + code), { code }));
    fs.rm = (target, ...rest) => String(target).endsWith("journal.json") ? fail("EIO") : rm(target, ...rest);
    fs.rename = (source, target) => /previous.extensions$/.test(String(source)) ? fail("EIO") : rename(source, target);
  `;
  const panel = await startPanelHarness({
    env: {
      CBPANEL_SHELL: "desktop",
      CBPANEL_DESKTOP_TOKEN: TOKEN,
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(faults)}`,
    },
    prepareDataDir: async (dataDir) => {
      const repository = new SqlitePanelRepository({ dataDir });
      const service = backupService(dataDir, repository);
      const backedUp = await repository.createProfile({ name: "In Backup" });
      await writeEnvironmentFiles(dataDir, backedUp.id, 1);
      await service.exportToBackup({ outputPath: path.join(dataDir, "scene.cbpb") });
      await repository.softDeleteEnvironment(backedUp.id);
      await repository.permanentlyDeleteEnvironment(backedUp.id);
      await fs.rm(path.join(dataDir, "browser-data", backedUp.id), { recursive: true });
      id = (await repository.createProfile({ name: "Mine" })).id;
      await writeEnvironmentFiles(dataDir, id, 1);
      repository.close();
    },
  });
  const request = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${panel.baseUrl}${route}`, {
      method,
      headers: { "content-type": "application/json", "x-cbpanel-token": TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => undefined) as Record<string, unknown> };
  };
  try {
    const started = await request("POST", "/api/app-backups/restore", { inputPath: path.join(panel.dataDir, "scene.cbpb") });
    let operation = started.body.operation as AppBackupOperation;
    for (let attempt = 0; attempt < 600 && !["succeeded", "failed"].includes(operation.status); attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      operation = (await request("GET", `/api/app-backups/operations/${operation.id}`)).body as unknown as AppBackupOperation;
    }
    assert.equal(operation.status, "failed");
    assert.match(operation.error ?? "", /has to be recovered first/);
    // The state that makes a cleanup dangerous: no row names the user's own directory.
    assert.deepEqual(await fs.readdir(path.join(panel.dataDir, "browser-data")), [id]);
    assert.equal((await request("GET", `/api/environments/${id}`)).status, 404);

    for (const [method, route, body] of [
      ["POST", "/api/storage/browser-data/prune"],
      ["DELETE", "/api/trash/environments"],
      ["POST", "/api/groups", { name: "Would be lost" }],
      ["PUT", "/api/settings", {}],
    ] as const) {
      const refused = await request(method, route, body);
      assert.equal(refused.status, 409, route);
      assert.equal(refused.body.code, "ENVIRONMENT_DATA_OPERATION_IN_PROGRESS", route);
    }
    assert.equal((await request("GET", "/api/state")).status, 200);

    assert.equal((await request("POST", "/api/desktop/shutdown")).status, 202);
    await waitUntilUnreachable(panel.baseUrl);
    const repository = new SqlitePanelRepository({ dataDir: panel.dataDir });
    try {
      const { outcome, cleanup } = await backupService(panel.dataDir, repository).recoverInterruptedRestore();
      await cleanup;
      assert.equal(outcome, "rolled-back");
      assert.deepEqual((await repository.listEnvironments()).map((environment) => environment.id), [id]);
      assert.equal(await fs.readFile(path.join(panel.dataDir, "browser-data", id, "file-0"), "utf8"), "file 0");
    } finally {
      repository.close();
    }
  } finally {
    await panel.dispose();
  }
});

function backupService(dataDir: string, repository: SqlitePanelRepository): AppBackupService {
  return new AppBackupService({
    repository,
    browserDataDir: path.join(dataDir, "browser-data"),
    extensionCacheDir: path.join(dataDir, "extensions"),
    activeEnvironmentIds: () => new Set(),
  });
}

async function writeEnvironmentFiles(dataDir: string, id: string, count: number): Promise<void> {
  const directory = path.join(dataDir, "browser-data", id);
  await fs.mkdir(directory, { recursive: true });
  for (let index = 0; index < count; index += 1) await fs.writeFile(path.join(directory, `file-${index}`), `file ${index}`);
}

async function waitUntilUnreachable(baseUrl: string): Promise<void> {
  for (let attempt = 0; attempt < 1_200; attempt += 1) {
    try {
      await (await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(1_000) })).arrayBuffer();
    } catch (error) {
      if ((error as Error).name !== "TimeoutError") return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The panel did not exit after a shutdown request.");
}
