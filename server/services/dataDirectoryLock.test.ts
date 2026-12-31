import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { StartupError } from "../lib/startupError";
import { acquireDataDirectoryLock } from "./dataDirectoryLock";

const MODULE_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "dataDirectoryLock.ts")).href;

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-lock-"));
  try {
    // A missing directory is the first start of a fresh installation.
    await run(path.join(directory, "data"));
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function startHolder(dataDir: string): Promise<ChildProcess> {
  const script = `
    const { acquireDataDirectoryLock } = await import(${JSON.stringify(MODULE_URL)});
    globalThis.lock = await acquireDataDirectoryLock({ dataDir: process.argv[1], port: 4321, waitMs: 0 });
    setInterval(() => undefined, 1000);
    process.stdout.write("locked");
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, dataDir], {
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  await Promise.race([
    once(child.stdout!, "data"),
    once(child, "exit").then(() => { throw new Error("The lock holder exited early."); }),
  ]);
  return child;
}

test("a data directory held by a live process is refused, and a killed holder leaves nothing stale", async () => withDataDir(async (dataDir) => {
  const holder = await startHolder(dataDir);
  try {
    await assert.rejects(acquireDataDirectoryLock({ dataDir, port: 1, waitMs: 0 }), (error: unknown) => {
      assert.ok(error instanceof StartupError);
      assert.match(error.message, new RegExp(`process ${holder.pid}, http://127\\.0\\.0\\.1:4321`));
      assert.ok(error.message.includes(dataDir));
      return true;
    });
  } finally {
    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
  }
  // The dead holder's files are still there, naming a pid that may be reused by now.
  assert.ok((await fs.readdir(dataDir)).includes("cbpanel.lock.json"));
  (await acquireDataDirectoryLock({ dataDir, port: 1, waitMs: 2_000 })).release();
}));

test("a holder that is finishing a data operation is explained, and never named as something to stop", async () => withDataDir(async (dataDir) => {
  const first = await acquireDataDirectoryLock({ dataDir, port: 1, waitMs: 0 });
  await first.markFinishing("app-backup");
  await assert.rejects(acquireDataDirectoryLock({ dataDir, port: 2, waitMs: 0 }), (error: unknown) => {
    assert.ok(error instanceof StartupError);
    assert.match(error.message, new RegExp(`process ${process.pid}\\) is still finishing a full backup or restore`));
    assert.match(error.message, /ends by itself.*Do not stop it/);
    assert.doesNotMatch(error.message, /Stop it first/);
    return true;
  });
  first.release();
  // The next holder is an ordinary one again.
  const second = await acquireDataDirectoryLock({ dataDir, port: 3, waitMs: 0 });
  await assert.rejects(acquireDataDirectoryLock({ dataDir, port: 4, waitMs: 0 }), /Stop it first/);
  second.release();
}));

test("a second start waits for a server that is still shutting down", async () => withDataDir(async (dataDir) => {
  const first = await acquireDataDirectoryLock({ dataDir, port: 1, waitMs: 0 });
  const second = acquireDataDirectoryLock({ dataDir, port: 2, waitMs: 10_000 });
  setTimeout(() => first.release(), 300);
  (await second).release();
}));
