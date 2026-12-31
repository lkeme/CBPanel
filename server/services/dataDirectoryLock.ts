import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StartupError } from "../lib/startupError";
import { renameWithRetry } from "./renameWithRetry";
import type { DataMutationKind } from "./dataMutationCoordinator";

const LOCK_FILE = "cbpanel.lock";
const OWNER_FILE = "cbpanel.lock.json";
const RETRY_INTERVAL_MS = 200;
const SQLITE_BUSY = 5;
// A collected DatabaseSync closes its file, which would drop the lock while the server still runs.
const heldLocks = new Set<DatabaseSync>();

type LockOwner = {
  pid: number;
  port: number;
  startedAt: string;
  /** Set while the holder is shutting down and only waits for this operation. */
  finishing?: DataMutationKind;
};

export type DataDirectoryLock = {
  /** Lets a later start explain why this process is still here, instead of asking the user to stop it. */
  markFinishing(operation: DataMutationKind): Promise<void>;
  release(): void;
};

/**
 * Makes this process the only one that works on the data directory.
 *
 * Startup deletes staged extension downloads, replays commit journals and assumes that no browser is
 * running yet, all of which damages the state of a server that is still alive. The lock is an SQLite
 * exclusive lock on an otherwise empty file rather than a pid file: the operating system drops it when the
 * holder dies in any way, so there is no stale lock to detect and no reused pid to mistake for the holder.
 *
 * `waitMs` covers a previous server that is still closing its browsers.
 */
export async function acquireDataDirectoryLock(options: {
  dataDir: string;
  port: number;
  waitMs: number;
}): Promise<DataDirectoryLock> {
  await fs.mkdir(options.dataDir, { recursive: true });
  const lockPath = path.join(options.dataDir, LOCK_FILE);
  const ownerPath = path.join(options.dataDir, OWNER_FILE);
  const deadline = Date.now() + options.waitMs;
  let database: DatabaseSync | undefined;
  while (!(database = tryLock(lockPath))) {
    if (Date.now() >= deadline) throw lockedError(options.dataDir, await readOwner(ownerPath));
    await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
  }
  const held = database;
  heldLocks.add(held);
  const owner: LockOwner = { pid: process.pid, port: options.port, startedAt: new Date().toISOString() };
  // Only names the holder in the refusal above; the lock does not depend on it.
  await fs.writeFile(ownerPath, `${JSON.stringify(owner)}\n`, "utf8").catch(() => undefined);
  return {
    markFinishing: async (operation) => {
      // Renamed into place: a start that reads the file meanwhile must not find it half written.
      const temporary = `${ownerPath}.tmp`;
      await fs.writeFile(temporary, `${JSON.stringify({ ...owner, finishing: operation })}\n`, "utf8");
      await renameWithRetry(temporary, ownerPath);
    },
    release: () => {
      heldLocks.delete(held);
      if (held.isOpen) held.close();
    },
  };
}

function tryLock(lockPath: string): DatabaseSync | undefined {
  const database = new DatabaseSync(lockPath);
  try {
    database.exec("BEGIN EXCLUSIVE");
    return database;
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

async function readOwner(ownerPath: string): Promise<LockOwner | undefined> {
  try {
    const owner = JSON.parse(await fs.readFile(ownerPath, "utf8")) as Partial<LockOwner>;
    return typeof owner.pid === "number" && typeof owner.port === "number" ? (owner as LockOwner) : undefined;
  } catch {
    return undefined;
  }
}

function lockedError(dataDir: string, owner: LockOwner | undefined): StartupError {
  if (owner?.finishing) {
    return new StartupError(
      `The previous CBPanel server (process ${owner.pid}) is still finishing ${finishingLabel(owner.finishing)} in the data directory ${dataDir}. `
        + "It ends by itself when that is done. Do not stop it; start CBPanel again in a few minutes.",
    );
  }
  const holder = owner ? ` (process ${owner.pid}, http://127.0.0.1:${owner.port})` : "";
  return new StartupError(
    `Another CBPanel server${holder} is already using the data directory ${dataDir}. `
      + "Stop it first, or set CBPANEL_DATA_DIR to a different directory.",
  );
}

function finishingLabel(operation: DataMutationKind): string {
  switch (operation) {
    case "app-backup": return "a full backup or restore";
    case "environment-package": return "an environment package export or import";
    default: return "an extension change";
  }
}
