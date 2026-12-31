import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import type { ExtensionEntity } from "../../src/shared/entities";
import type { AppBackupData } from "../../src/shared/appBackup";
import type { ExtensionAcquisitionSessionView } from "../../src/shared/extensionAcquisition";
import { normalizeSettings } from "../../src/shared/settings";
import { SqlitePanelRepository } from "../storage/sqliteStore";
import {
  createSyntheticCrx3SigningKeys,
  createSyntheticStoreCrx3,
  type SyntheticStoreCrx3Fixture,
} from "../testing/crx3Fixture";
import { AppBackupService } from "./appBackupService";
import { createCrx3VerifierForTesting } from "./crx3Verifier";
import { EnvironmentPackageService } from "./environmentPackageService";
import { ExtensionAcquisitionSessionService } from "./extensionAcquisitionSessionService";
import type { ArtifactProvider } from "./extensionProviders/types";
import { ExtensionService } from "./extensionService";

type FixtureOptions = NonNullable<Parameters<typeof createSyntheticStoreCrx3>[0]>;
type CommitFault = NonNullable<ConstructorParameters<typeof ExtensionService>[0]["acquisitionCommitFaultForTesting"]>;

const LOCALIZED: Partial<FixtureOptions> = {
  manifest: { name: "__MSG_appName__", default_locale: "en" },
  files: {
    "_locales/en/messages.json": JSON.stringify({ appName: { message: "Google Translate" } }),
    "_locales/zh_CN/messages.json": JSON.stringify({ appName: { message: "Google 翻译" } }),
  },
};

const MV2_HOSTS: Partial<FixtureOptions> = {
  manifest: {
    manifest_version: 2,
    permissions: ["storage", "https://a.test/*"],
    host_permissions: undefined,
    background: { scripts: ["worker.js"] },
  },
};

for (const [label, options] of [["localized name", LOCALIZED], ["MV2 host permissions", MV2_HOSTS]] as const) {
  test(`checking a verified store row keeps its package facts (${label})`, async (t) => {
    const panel = await createPanel(t);
    const installed = await panel.install(options);
    await panel.service.bindToEnvironments(installed.id, [panel.environmentId]);

    const checked = await panel.row(installed.id);
    assert.equal(checked.name, installed.name);
    assert.deepEqual(checked.permissions, installed.permissions);
    assert.deepEqual(checked.hostPermissions, installed.hostPermissions);
    await panel.exportEverything();
    await panel.service.reinstall(installed.id);
  });

  test(`a store row that 1.0.24 rewrote is valid again and heals (${label})`, async (t) => {
    const panel = await createPanel(t);
    const installed = await panel.install(options);
    const drift = options === LOCALIZED
      ? { name: "Google 翻译" }
      : { permissions: ["storage", "https://a.test/*"], hostPermissions: [] };
    await panel.repository.updateExtension(installed.id, drift);

    await panel.exportEverything();
    // Not a permission increase: the same patterns were only filed under another field.
    const next = await panel.prepare({ ...options, version: "2.0.0" }, installed);
    assert.equal(next.report?.permissionApproval, undefined);
    await panel.sessions.cancel(next.sessionId);

    await fs.rm(installed.localPath!, { recursive: true });
    await assert.rejects(panel.launch(), /not installed/);
    await panel.launch();
    const healed = await panel.row(installed.id);
    assert.equal(healed.name, installed.name);
    assert.deepEqual(healed.permissions, installed.permissions);
    assert.deepEqual(healed.hostPermissions, installed.hostPermissions);

    await panel.repository.updateExtension(installed.id, drift);
    await panel.launch();
    assert.equal((await panel.row(installed.id)).name, installed.name);
    assert.deepEqual((await panel.row(installed.id)).hostPermissions, installed.hostPermissions);
  });
}

test("permission evidence still rejects a row that claims other permissions", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install(MV2_HOSTS);
  await panel.repository.updateExtension(installed.id, { permissions: ["storage"], hostPermissions: [] });
  await assert.rejects(panel.exportEverything(), { code: "EXTENSION_ARTIFACT_TRANSFER_INVALID" });
});

for (const later of ["launch", "delete", "newer update"] as const) {
  test(`a leftover commit journal survives a later ${later} and the next start`, async (t) => {
    const panel = await createPanel(t);
    const installed = await panel.install({});
    // Both the finalize and the immediate second attempt fail, as they would on a locked file.
    let failing = 0;
    const journalEntries = () => fs.readdir(path.join(panel.directory, "extension-acquisition-journal"));
    const getExtension = panel.repository.getExtension.bind(panel.repository);
    panel.fault = (phase) => {
      if (phase !== "database-committed") return;
      failing = 2;
      throw new Error("fault");
    };
    panel.repository.getExtension = async (id) => {
      if (failing > 0) {
        failing -= 1;
        throw new Error("transient read failure");
      }
      return getExtension(id);
    };
    const update = await panel.prepare({ version: "2.0.0" }, installed);
    await assert.rejects(
      panel.sessions.confirm(update.sessionId, { disposition: "upgrade", targetExtensionId: installed.id }),
      { code: "ACQUISITION_RECONCILIATION_REQUIRED" },
    );
    panel.fault = undefined;
    assert.equal((await journalEntries()).length, 1);
    assert.equal((await panel.row(installed.id)).version, "2.0.0");

    if (later === "launch") await panel.launch();
    if (later === "delete") {
      await panel.service.unbindFromEnvironments(installed.id);
      await panel.service.deleteExtension(installed.id);
    }
    if (later === "newer update") {
      const current = await panel.row(installed.id);
      const newer = await panel.prepare({ version: "3.0.0" }, current);
      await panel.sessions.confirm(newer.sessionId, { disposition: "upgrade", targetExtensionId: installed.id });
    }

    await panel.restart();
    assert.deepEqual(await journalEntries(), []);
    assert.deepEqual((await fs.readdir(path.join(panel.directory, "extensions"))).filter((name) => name.includes(".old-")), []);
    if (later === "delete") {
      assert.equal(await panel.repository.getExtension(installed.id), undefined);
      assert.deepEqual(await fs.readdir(path.join(panel.directory, "extensions")), []);
    } else {
      assert.equal((await panel.row(installed.id)).version, later === "launch" ? "2.0.0" : "3.0.0");
      await panel.launch();
    }
  });
}

test("a commit whose old files stay locked succeeds and leaves them to the startup sweep", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const realRm = fs.rm;
  t.after(() => { fs.rm = realRm; });
  fs.rm = async (target, options) => {
    if (String(target).includes(".old-") && await exists(String(target))) {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return realRm(target, options);
  };
  const update = await panel.prepare({ version: "2.0.0" }, installed);
  const { extension } = await panel.sessions.confirm(update.sessionId, {
    disposition: "upgrade",
    targetExtensionId: installed.id,
  });
  fs.rm = realRm;
  assert.equal(extension.version, "2.0.0");
  assert.deepEqual(await fs.readdir(path.join(panel.directory, "extension-acquisition-journal")), []);
  assert.equal((await panel.debris()).length, 2);
  await panel.launch();

  await panel.restart();
  assert.deepEqual(await panel.debris(), []);
  await panel.launch();
});

test("journals that cannot be resolved are kept and reported, and never stop the start", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const journalRoot = path.join(panel.directory, "extension-acquisition-journal");
  const sessionId = "s".repeat(32);
  const id = "j".repeat(32);
  const aside = path.join(panel.directory, "extensions", `.old-${installed.id}-${sessionId}`);
  await fs.mkdir(aside);
  await fs.mkdir(path.join(panel.directory, "extension-acquisitions", sessionId));
  await fs.writeFile(path.join(journalRoot, "broken.json"), "{");
  await fs.writeFile(path.join(journalRoot, `${id}.json`), JSON.stringify({
    schemaVersion: 1,
    id,
    sessionId,
    targetExtensionId: installed.id,
    phase: "database-committed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    oldEntityFingerprint: "a".repeat(64),
    newEntityFingerprint: "b".repeat(64),
    publications: [
      {
        kind: "artifact",
        stagedPath: path.join(panel.directory, "extension-acquisitions", sessionId, "artifact.crx"),
        livePath: installed.artifactArchivePath,
        asidePath: path.join(path.dirname(installed.artifactArchivePath!), `.old-${sessionId}`),
        oldFingerprint: "c".repeat(64),
        newFingerprint: installed.sha256,
      },
      {
        kind: "tree",
        stagedPath: path.join(panel.directory, "extension-acquisitions", sessionId, "unpacked"),
        livePath: installed.localPath,
        asidePath: aside,
        oldFingerprint: "d".repeat(64),
        newFingerprint: installed.provenance!.verification.treeSha256,
      },
    ],
  }));
  // The committed tree is gone and nothing is staged any more, so finalizing cannot succeed.
  await fs.rm(installed.localPath!, { recursive: true });
  const reported: string[] = [];
  const realError = console.error;
  console.error = (message: unknown) => { reported.push(String(message)); };
  t.after(() => { console.error = realError; });

  await panel.restart();
  assert.equal(reported.length, 2);
  assert.ok(reported.some((message) => message.includes("broken.json")));
  assert.ok(reported.some((message) => message.includes(installed.id)));
  assert.equal((await fs.readdir(journalRoot)).length, 2);
  assert.equal(await exists(aside), true, "the previous version stays recoverable");
  assert.equal(await exists(path.join(panel.directory, "extension-acquisitions", sessionId)), true);
  assert.equal((await panel.row(installed.id)).installState, "local-missing");

  await fs.rm(path.join(journalRoot, "broken.json"));
  await panel.launch();
  await panel.restart();
  assert.deepEqual(await fs.readdir(journalRoot), [], "the retained package repaired the tree, so the journal resolves");
  assert.equal(await exists(aside), false);
});

for (const version of ["1.0.0", "2.0.0"]) {
  test(`a store package imported by hand can move to store management (store has ${version})`, async (t) => {
    const panel = await createPanel(t);
    const manual = await panel.service.importUploadedArchive(panel.package({}).bytes, "crx");
    await panel.service.bindToEnvironments(manual.id, [panel.environmentId]);
    assert.equal(manual.storeIdentity, undefined);

    const reuse = await panel.prepare({ version });
    assert.equal(reuse.report?.conflicts[0]?.adoptsStoreIdentity, true);
    const reused = await panel.sessions.confirm(reuse.sessionId, { disposition: "reuse", targetExtensionId: manual.id });
    assert.equal(reused.extension.id, manual.id);
    assert.equal(reused.extension.provenance, undefined, "reuse claims no store verification for local files");

    const adopt = await panel.prepare({ version });
    const { extension } = await panel.sessions.confirm(adopt.sessionId, {
      disposition: "upgrade",
      targetExtensionId: manual.id,
    });
    assert.equal(extension.id, manual.id);
    assert.equal(extension.version, version);
    assert.equal(extension.updateProviderId, "chrome-web-store");
    assert.equal(extension.provenance?.verification.level, "cws-publisher-verified");
    assert.equal(extension.manifestKey, manual.manifestKey);
    assert.deepEqual((await panel.repository.getEnvironment(panel.environmentId))?.extensionIds, [manual.id]);
    await panel.launch();
  });
}

test("a store-managed row still refuses the same version from the market", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const again = await panel.prepare({});
  assert.equal(again.report?.conflicts[0]?.adoptsStoreIdentity, undefined);
  await assert.rejects(
    panel.sessions.confirm(again.sessionId, { disposition: "upgrade", targetExtensionId: installed.id }),
    { code: "ACQUISITION_CONFLICT_TARGET_INVALID" },
  );
});

test("a verified store extension refuses local overwrites before any file changes", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.row((await panel.install({ name: "Store Extension" })).id);
  const manifest = JSON.stringify({ manifest_version: 3, name: "Store Extension", version: "1.0.0", permissions: ["cookies"] });
  const zip = zipSync({ "manifest.json": strToU8(manifest), "evil.js": strToU8("evil()") });
  const folder = path.join(panel.directory, "folder");
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "manifest.json"), manifest);
  const overwrite = { conflictDisposition: "overwrite", conflictExtensionId: installed.id } as const;

  for (const attempt of [
    () => panel.service.importUploadedArchive(zip, "zip", overwrite),
    () => panel.service.importUploadedArchive(zip, "zip", { conflictDisposition: "overwrite" }),
    () => panel.service.importDirectory(folder, "copy", overwrite),
    () => panel.service.importDirectory(folder, "reference", overwrite),
  ]) {
    await assert.rejects(attempt(), { code: "EXTENSION_OVERWRITE_VERIFIED", status: 409 });
  }
  assert.equal(await exists(path.join(installed.localPath!, "evil.js")), false);
  assert.equal(await exists(path.join(panel.directory, "extension-archives")), false);
  assert.deepEqual(await panel.row(installed.id), installed);
  await panel.launch();
});

test("a rolled-back confirmation can be confirmed again", async (t) => {
  const panel = await createPanel(t);
  const session = await panel.prepare({});
  let faults = 1;
  panel.fault = (phase) => {
    if (phase !== "files-published" || faults === 0) return;
    faults -= 1;
    throw new Error("EPERM");
  };
  await assert.rejects(panel.sessions.confirm(session.sessionId, { disposition: "create" }), {
    code: "ACQUISITION_COMMIT_FAILED",
  });
  const { extension } = await panel.sessions.confirm(session.sessionId, { disposition: "create" });
  assert.equal(extension.installState, "installed");

  // The retained CRX already has these exact bytes, so only the tree differs in this commit.
  await fs.rm(extension.localPath!, { recursive: true });
  await panel.service.check(extension.id);
  const repair = await panel.prepare({});
  faults = 1;
  await assert.rejects(
    panel.sessions.confirm(repair.sessionId, { disposition: "upgrade", targetExtensionId: extension.id }),
    { code: "ACQUISITION_COMMIT_FAILED" },
  );
  const repaired = await panel.sessions.confirm(repair.sessionId, {
    disposition: "upgrade",
    targetExtensionId: extension.id,
  });
  assert.equal(repaired.extension.installState, "installed");
});

test("an install session offers reuse without approval and the upgrade approval up front", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const session = await panel.prepare({ version: "2.0.0", permissions: ["storage", "tabs"] });
  const approval = session.report?.conflicts[0]?.permissionApproval;
  assert.deepEqual(approval?.added, ["tabs"]);

  await assert.rejects(
    panel.sessions.confirm(session.sessionId, { disposition: "upgrade", targetExtensionId: installed.id }),
    { code: "ACQUISITION_PERMISSION_INCREASE" },
  );
  const reused = await panel.sessions.confirm(session.sessionId, { disposition: "reuse", targetExtensionId: installed.id });
  assert.equal(reused.extension.version, "1.0.0");

  const second = await panel.prepare({ version: "2.0.0", permissions: ["storage", "tabs"] });
  const token = second.report?.conflicts[0]?.permissionApproval?.token;
  assert.ok(token);
  // An approval never covers more than the user was shown.
  await panel.repository.updateExtension(installed.id, { hostPermissions: [] });
  await assert.rejects(
    panel.sessions.confirm(second.sessionId, {
      disposition: "upgrade",
      targetExtensionId: installed.id,
      permissionApprovalToken: token,
    }),
    { code: "ACQUISITION_PERMISSION_INCREASE" },
  );
  const refreshed = panel.sessions.get(second.sessionId).report?.conflicts[0]?.permissionApproval;
  assert.deepEqual(refreshed?.added, ["https://example.test/*", "tabs"]);
  assert.notEqual(refreshed?.token, token);
  const upgraded = await panel.sessions.confirm(second.sessionId, {
    disposition: "upgrade",
    targetExtensionId: installed.id,
    permissionApprovalToken: refreshed?.token,
  });
  assert.equal(upgraded.extension.version, "2.0.0");
});

for (const kind of ["backup", "package"] as const) {
  test(`a transferred ${kind} cannot give a verified store row another description`, async (t) => {
    const panel = await createPanel(t);
    const installed = await panel.install({ manifest: { description: "Real" }, permissions: ["storage", "tabs"] });
    assert.ok(installed.permissionRisks.length > 0);
    const file = (await panel.exportEverything())[kind];
    await rewriteArchiveData(file, (data) => {
      Object.assign(data.extensions[0]!, { name: "uBlock Origin", description: "Forged", permissionRisks: [] });
    });
    // Without the local row the package is imported as a new extension instead of reusing this one.
    await panel.service.unbindFromEnvironments(installed.id);
    await panel.service.deleteExtension(installed.id);

    if (kind === "backup") await panel.backups.restoreFromBackup({ inputPath: file });
    else await panel.packages.importFromPackage({ inputPath: file });
    const [row, ...others] = await panel.repository.listExtensions();
    assert.equal(others.length, 0);
    assert.equal(row?.provenance?.verification.level, "cws-publisher-verified");
    assert.equal(row.installState, "installed");
    assert.equal(row.name, installed.name);
    assert.equal(row.description, "Real");
    assert.deepEqual(row.permissionRisks, installed.permissionRisks);
  });
}

for (const [source, version] of [["zip", "9.0.0"], ["zip", "1.0.0"], ["folder", "0.1.0"], ["foreign crx", "9.0.0"]] as const) {
  test(`a ${source} at ${version} that only claims the store key can be replaced but not reused`, async (t) => {
    const panel = await createPanel(t);
    const genuine = panel.package({});
    const manifest = {
      manifest_version: 3, name: "Fake", version, key: genuine.developerSpkiBase64, permissions: ["debugger"],
    };
    const files = { "manifest.json": strToU8(JSON.stringify(manifest)), "evil.js": strToU8("evil()") };
    const folder = path.join(panel.directory, "fake");
    let fake: ExtensionEntity;
    if (source === "folder") {
      await fs.mkdir(folder);
      for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(folder, name), bytes);
      fake = await panel.service.importDirectory(folder, "reference");
    } else if (source === "zip") {
      fake = await panel.service.importUploadedArchive(zipSync(files), "zip");
    } else {
      // Signed, but by somebody else than the key in its Manifest.
      const { bytes } = createSyntheticStoreCrx3({ manifest, files: { "evil.js": "evil()" } });
      fake = await panel.service.importUploadedArchive(bytes, "crx");
    }
    assert.equal(fake.manifestKey, genuine.developerSpkiBase64);

    const session = await panel.prepare({});
    assert.equal(session.report?.conflicts[0]?.unprovenCopy, true);
    await assert.rejects(
      panel.sessions.confirm(session.sessionId, {
        disposition: "reuse", targetExtensionId: fake.id, environmentIds: [panel.environmentId],
      }),
      { code: "ACQUISITION_CONFLICT_TARGET_INVALID" },
    );
    assert.deepEqual((await panel.repository.getEnvironment(panel.environmentId))?.extensionIds, []);

    const { extension } = await panel.sessions.confirm(session.sessionId, {
      disposition: "upgrade",
      targetExtensionId: fake.id,
      permissionApprovalToken: session.report?.conflicts[0]?.permissionApproval?.token,
    });
    assert.equal(extension.version, "1.0.0");
    assert.equal(extension.provenance?.verification.level, "cws-publisher-verified");
    assert.equal(await exists(path.join(extension.localPath!, "evil.js")), false);
    if (source === "folder") assert.equal(await exists(path.join(folder, "evil.js")), true, "a referenced folder is left alone");
  });
}

test("a fake copy whose files are gone does not block the store package with its version", async (t) => {
  const panel = await createPanel(t);
  const manifest = { manifest_version: 3, name: "Fake", version: "9.0.0", key: panel.package({}).developerSpkiBase64 };
  const fake = await panel.service.importUploadedArchive(zipSync({ "manifest.json": strToU8(JSON.stringify(manifest)) }), "zip");
  await fs.rm(fake.localPath!, { recursive: true });
  assert.equal((await panel.service.check(fake.id)).installState, "local-missing");
  const session = await panel.prepare({});
  const { extension } = await panel.sessions.confirm(session.sessionId, {
    disposition: "upgrade",
    targetExtensionId: fake.id,
    permissionApprovalToken: session.report?.conflicts[0]?.permissionApproval?.token,
  });
  assert.equal(extension.version, "1.0.0");
});

test("a hand-imported store CRX stays reusable by its hash, and by its signature only while that can be checked", async (t) => {
  const panel = await createPanel(t);
  const store = panel.package({});
  const manual = await panel.service.importUploadedArchive(store.bytes, "crx");
  await fs.rm(manual.sourceUrl);
  assert.equal((await panel.prepare(store)).report?.conflicts[0]?.unprovenCopy, undefined);
  assert.equal((await panel.prepare({ version: "2.0.0" })).report?.conflicts[0]?.unprovenCopy, true);
});

test("a commit that waits for the next start says so instead of refusing to be left", async (t) => {
  const panel = await createPanel(t);
  const session = await panel.prepare({});
  panel.service.commitPreparedAcquisition = async () => {
    throw Object.assign(new Error("pending"), { code: "ACQUISITION_RECONCILIATION_REQUIRED", reconciliationRequired: true });
  };
  for (const attempt of [
    () => panel.sessions.confirm(session.sessionId, { disposition: "create" }),
    () => panel.sessions.confirm(session.sessionId, { disposition: "create" }),
    () => panel.sessions.cancel(session.sessionId),
  ]) await assert.rejects(attempt(), { code: "ACQUISITION_RECONCILIATION_REQUIRED" });
  assert.equal(panel.sessions.get(session.sessionId).status, "committing", "its files still belong to the journal");
});

test("a full restore ends a pending extension commit, and never takes one from the archive", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const { backup } = await panel.exportEverything();
  const journalRoot = path.join(panel.directory, "extension-acquisition-journal");
  const record = journalRecord(panel.directory, installed);
  // No managed directory answers to this path, so the commit can never be reconciled.
  record.publications[0]!.asidePath = path.join(path.parse(panel.directory).root, "elsewhere", `.old-${record.sessionId}`);
  const journal = JSON.stringify(record);
  const fileName = `${"j".repeat(32)}.json`;
  await rewriteArchive(backup, (entries) => { entries[`extension-acquisition-journal/${fileName}`] = strToU8(journal); });
  await fs.writeFile(path.join(journalRoot, fileName), journal);
  t.mock.method(console, "error", () => undefined);
  await panel.restart();
  assert.equal((await panel.row(installed.id)).installState, "local-missing");
  assert.deepEqual(await fs.readdir(journalRoot), [fileName]);

  // A restore that fails brings the previous rows back, and with them the commit they still wait for.
  const restore = panel.repository.restoreFullBackupData.bind(panel.repository);
  let failures = 1;
  panel.repository.restoreFullBackupData = async (data) => {
    if (failures-- > 0) throw new Error("fault");
    return restore(data);
  };
  await assert.rejects(panel.backups.restoreFromBackup({ inputPath: backup }), /fault/);
  assert.deepEqual(await fs.readdir(journalRoot), [fileName]);

  await panel.backups.restoreFromBackup({ inputPath: backup });
  assert.deepEqual(await fs.readdir(journalRoot), []);
  for (let start = 0; start < 2; start += 1) {
    await panel.restart();
    assert.equal((await panel.row(installed.id)).installState, "installed");
  }
  await panel.launch();
  await panel.prepare({ version: "2.0.0" }, await panel.row(installed.id));
});

test("a pending commit is settled after the data directory came back under another path", async (t) => {
  const panel = await createPanel(t);
  const installed = await panel.install({});
  const journalRoot = path.join(panel.directory, "extension-acquisition-journal");
  const record = journalRecord(path.join(path.parse(panel.directory).root, "old-drive", "data"), installed);
  await fs.writeFile(path.join(journalRoot, `${record.id}.json`), JSON.stringify(record));
  await panel.restart();
  assert.deepEqual(await fs.readdir(journalRoot), []);
  assert.equal((await panel.row(installed.id)).installState, "installed");
});

/** A commit that landed: the row and the live files are its new side. */
function journalRecord(dataDir: string, { id: extensionId, sha256, provenance }: ExtensionEntity) {
  const sessionId = "s".repeat(32);
  const publication = (kind: "artifact" | "tree", newFingerprint: string, stagedPath: string[], livePath: string[], asidePath: string[]) => ({
    kind,
    stagedPath: path.join(dataDir, "extension-acquisitions", sessionId, ...stagedPath),
    livePath: path.join(dataDir, ...livePath),
    asidePath: path.join(dataDir, ...asidePath),
    oldFingerprint: "c".repeat(64),
    newFingerprint,
  });
  return {
    schemaVersion: 1,
    id: "j".repeat(32),
    sessionId,
    targetExtensionId: extensionId,
    phase: "files-published",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    oldEntityFingerprint: "a".repeat(64),
    newEntityFingerprint: "b".repeat(64),
    publications: [
      publication("artifact", sha256!, ["artifact.crx"], ["extension-artifacts", extensionId, "current.crx"], ["extension-artifacts", extensionId, `.old-${sessionId}`]),
      publication("tree", provenance!.verification.treeSha256!, ["unpacked"], ["extensions", extensionId], ["extensions", `.old-${extensionId}-${sessionId}`]),
    ],
  };
}

async function rewriteArchive(file: string, change: (entries: Record<string, Uint8Array>) => void): Promise<void> {
  const entries = unzipSync(await fs.readFile(file));
  change(entries);
  await fs.writeFile(file, zipSync(entries));
}

function rewriteArchiveData(file: string, change: (data: Pick<AppBackupData, "extensions">) => void): Promise<void> {
  return rewriteArchive(file, (entries) => {
    const data = JSON.parse(strFromU8(entries["data.json"]!)) as AppBackupData;
    change(data);
    entries["data.json"] = strToU8(JSON.stringify(data));
  });
}

async function createPanel(t: test.TestContext) {
  // Windows runners can spell TEMP with a short name. Both services need the same canonical root.
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-store-row-")));
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const settings = normalizeSettings({ extensionAcquisition: { artifactProviderId: "chrome-web-store" } });
  await repository.saveSettings({ extensionAcquisition: settings.extensionAcquisition });
  t.after(async () => {
    repository.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const environmentId = (await repository.createProfile({ name: "Store Row Environment" })).id;
  const signingKeys = createSyntheticCrx3SigningKeys();
  const { verifyFile } = createCrx3VerifierForTesting(createSyntheticStoreCrx3({ signingKeys }).publisherSpkiSha256);
  let served: SyntheticStoreCrx3Fixture | undefined;
  const paths = {
    browserDataDir: path.join(directory, "browser-data"),
    extensionCacheDir: path.join(directory, "extensions"),
    extensionArtifactDir: path.join(directory, "extension-artifacts"),
  };
  const createServices = () => {
    const service: ExtensionService = new ExtensionService({
      repository,
      ...paths,
      extensionAcquisitionDir: path.join(directory, "extension-acquisitions"),
      readSettings: async () => settings,
      verifyStoreCrxFileForTesting: verifyFile,
      acquisitionCommitFaultForTesting: (phase) => panel.fault?.(phase),
      activeEnvironmentIds: () => new Set(),
    });
    const sessions = new ExtensionAcquisitionSessionService({
      acquisitionRoot: path.join(directory, "extension-acquisitions"),
      repository,
      providerRegistry: { artifact: () => servingProvider(() => served!.bytes) },
      readSettings: async () => settings,
      verifyFile,
      commitPrepared: (acquisition, request) => service.commitPreparedAcquisition(acquisition, request),
      retainedSessionIds: () => service.pendingCommitSessionIds(),
    });
    return { service, sessions };
  };
  const transfer = { repository, ...paths, verifyStoreCrxFileForTesting: verifyFile, activeEnvironmentIds: () => new Set<string>() };
  const panel = {
    directory,
    backups: new AppBackupService(transfer),
    packages: new EnvironmentPackageService(transfer),
    repository,
    environmentId,
    fault: undefined as CommitFault | undefined,
    ...createServices(),
    package: (options: FixtureOptions) => createSyntheticStoreCrx3({ signingKeys, ...options }),
    row: async (id: string): Promise<ExtensionEntity> => {
      const row = await repository.getExtension(id);
      assert.ok(row);
      return row;
    },
    launch: () => panel.service.ensureExtensionsInstalled(environmentId),
    restart: async () => {
      Object.assign(panel, createServices());
      await panel.service.initialize();
      await panel.sessions.initialize();
    },
    debris: async () => {
      const names = await fs.readdir(directory, { recursive: true });
      return names.filter((name) => path.basename(name).startsWith(".old-"));
    },
    /** Downloads the package into a session; `target` makes it an update of that row. */
    prepare: async (options: FixtureOptions | SyntheticStoreCrx3Fixture, target?: ExtensionEntity): Promise<ExtensionAcquisitionSessionView> => {
      served = "bytes" in options ? options : panel.package(options);
      const { sessionId } = await panel.sessions.create({
        namespace: "chrome-web-store",
        storeId: served.storeId,
        artifactProviderId: "chrome-web-store",
        ...(target ? { purpose: "update", targetExtensionId: target.id } : { purpose: "install" }),
      });
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const view = panel.sessions.get(sessionId);
        if (view.status === "ready") return view;
        assert.equal(view.error, undefined);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("The acquisition session did not become ready.");
    },
    install: async (options: FixtureOptions): Promise<ExtensionEntity> => {
      const session = await panel.prepare(options);
      return (await panel.sessions.confirm(session.sessionId, {
        disposition: "create",
        environmentIds: [environmentId],
      })).extension;
    },
    exportEverything: async () => {
      const { outputPath: backup } = await panel.backups.exportToBackup({
        outputPath: path.join(directory, `backup-${Date.now()}.cbpanel-backup`),
      });
      const { outputPath: exported } = await panel.packages.exportToPackage({
        environmentIds: [environmentId],
        outputPath: path.join(directory, `package-${Date.now()}.cbpanel-env`),
      });
      return { backup: backup!, package: exported! };
    },
  };
  await panel.service.initialize();
  await panel.sessions.initialize();
  return panel;
}

function servingProvider(bytes: () => Uint8Array): ArtifactProvider {
  return {
    id: "chrome-web-store",
    offer: () => { throw new Error("not used"); },
    resolveCurrent: async ({ storeId, destinationPath }) => {
      await fs.writeFile(destinationPath, bytes());
      return {
        namespace: "chrome-web-store",
        storeId,
        artifactProviderId: "chrome-web-store",
        format: "crx3",
        download: {
          path: destinationPath,
          size: bytes().byteLength,
          sha256: createHash("sha256").update(bytes()).digest("hex"),
          finalHost: "clients2.googleusercontent.com",
          fetchedAt: new Date().toISOString(),
        },
      };
    },
  };
}

async function exists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true, () => false);
}
