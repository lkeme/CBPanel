import fs from "node:fs/promises";
import path from "node:path";
import type { AppBackupData } from "../../src/shared/appBackup";
import { pathExists, syncHandle } from "./archiveUtils";
import { renameWithRetry } from "./renameWithRetry";

export type ManagedDirectoryName = "browser-data" | "extensions" | "extension-artifacts" | "extension-acquisition-journal";

/**
 * publishing       live directories are being swapped; the database is untouched
 * files-published  every directory is swapped; the database commit may or may not have happened
 * rolling-back     an in-process failure is being undone
 */
type RestorePhase = "publishing" | "files-published" | "rolling-back";

/** Holds no paths: a portable data directory may come back under another drive letter. */
type RestoreJournal = {
  schemaVersion: 1;
  phase: RestorePhase;
};

export type RestoreRecoveryOutcome = "completed" | "rolled-back";

const JOURNAL_FILE = "journal.json";
const RESTORED_DATA_FILE = "restored-data.json";
const PREVIOUS_DATABASE_FILE = "previous.sqlite";

/** Where backups and packages are unpacked: on the data volume, so publishing them is a rename. */
export function defaultDataWorkDir(browserDataDir: string): string {
  return path.join(path.dirname(path.resolve(browserDataDir)), "backup-work");
}

export async function createWorkDirectory(root: string, prefix: "restore-" | "import-"): Promise<string> {
  await fs.mkdir(root, { recursive: true });
  return fs.mkdtemp(path.join(root, prefix));
}

/**
 * One full-backup restore on disk. Live directories are renamed aside and staged ones renamed in, and the
 * journal records how far that got, so an interrupted restore is finished or undone at the next start. A
 * work directory without a journal has nothing worth keeping: removing the journal is what ends a restore.
 */
export class RestoreTransaction {
  private constructor(
    readonly workDir: string,
    private readonly livePaths: Record<ManagedDirectoryName, string>,
    private journal: RestoreJournal,
  ) {}

  static stagingDir(workDir: string): string {
    return path.join(workDir, "staging");
  }

  static async begin(
    workDir: string,
    livePaths: Record<ManagedDirectoryName, string>,
    restored: AppBackupData,
    /** Copies the current database to the given path; a failure here leaves everything in place. */
    writePreviousDatabase: (targetPath: string) => Promise<void>,
  ): Promise<RestoreTransaction> {
    // With every live directory present, a copy under `previous` is the one sign that a swap began.
    for (const livePath of Object.values(livePaths)) {
      if (!(await entryExists(livePath))) await fs.mkdir(livePath, { recursive: true });
    }
    await writeDurably(path.join(workDir, RESTORED_DATA_FILE), JSON.stringify(restored));
    const previousDatabasePath = path.join(workDir, PREVIOUS_DATABASE_FILE);
    await writePreviousDatabase(previousDatabasePath);
    await syncFile(previousDatabasePath);
    const transaction = new RestoreTransaction(workDir, livePaths, { schemaVersion: 1, phase: "publishing" });
    await transaction.enter("publishing");
    return transaction;
  }

  static async open(
    workDir: string,
    livePaths: Record<ManagedDirectoryName, string>,
  ): Promise<RestoreTransaction | undefined> {
    const journalPath = path.join(workDir, JOURNAL_FILE);
    if (!(await pathExists(journalPath))) return undefined;
    return new RestoreTransaction(workDir, livePaths, parseJournal(await fs.readFile(journalPath, "utf8")));
  }

  get phase(): RestorePhase {
    return this.journal.phase;
  }

  async enter(phase: RestorePhase): Promise<void> {
    const journal = { ...this.journal, phase };
    await writeDurably(path.join(this.workDir, JOURNAL_FILE), JSON.stringify(journal));
    this.journal = journal;
  }

  async publishDirectory(name: ManagedDirectoryName): Promise<void> {
    await this.replaceDirectory(name, path.join(RestoreTransaction.stagingDir(this.workDir), name));
  }

  /** Leaves an empty directory; whatever the archive carries under this name is never published. */
  async clearDirectory(name: ManagedDirectoryName): Promise<void> {
    await this.replaceDirectory(name);
  }

  private async replaceDirectory(name: ManagedDirectoryName, stagedPath?: string): Promise<void> {
    const livePath = this.livePaths[name];
    await fs.mkdir(path.join(this.workDir, "previous"), { recursive: true });
    await renameWithRetry(livePath, this.previousPath(name));
    if (stagedPath && await pathExists(stagedPath)) await renameWithRetry(stagedPath, livePath);
    else await fs.mkdir(livePath, { recursive: true });
    await syncDirectory(path.dirname(livePath));
  }

  /** Puts the previous directories back. Safe to repeat after stopping at any point. */
  async rollbackDirectories(): Promise<void> {
    for (const name of Object.keys(this.livePaths) as ManagedDirectoryName[]) {
      const livePath = this.livePaths[name];
      const previousPath = this.previousPath(name);
      // Still at its original place, or already put back by an earlier attempt.
      if (!(await entryExists(previousPath))) continue;
      if (await entryExists(livePath)) {
        const discardedPath = path.join(this.workDir, "discarded", name);
        await fs.rm(discardedPath, { recursive: true, force: true });
        await fs.mkdir(path.dirname(discardedPath), { recursive: true });
        await renameWithRetry(livePath, discardedPath);
      }
      await renameWithRetry(previousPath, livePath);
      await syncDirectory(path.dirname(livePath));
    }
  }

  get previousDatabasePath(): string {
    return path.join(this.workDir, PREVIOUS_DATABASE_FILE);
  }

  /** Its extension paths name the data directory as it was when the restore began. */
  async readRestoredData(): Promise<AppBackupData> {
    return JSON.parse(await fs.readFile(path.join(this.workDir, RESTORED_DATA_FILE), "utf8")) as AppBackupData;
  }

  /** From here on the work directory is disposable; whatever is left of it is swept at the next start. */
  async end(): Promise<void> {
    await fs.rm(path.join(this.workDir, JOURNAL_FILE), { force: true });
    await syncDirectory(this.workDir);
  }

  private previousPath(name: ManagedDirectoryName): string {
    return path.join(this.workDir, "previous", name);
  }
}

/** Every work directory under `root`, split by whether it still owes a recovery. */
export async function listWorkDirectories(root: string): Promise<{ pending: string[]; stale: string[] }> {
  const pending: string[] = [];
  const stale: string[] = [];
  for (const name of await readDirectoryNames(root)) {
    if (!/^(?:restore|import)-/.test(name)) continue;
    const directory = path.join(root, name);
    (await pathExists(path.join(directory, JOURNAL_FILE)) ? pending : stale).push(directory);
  }
  return { pending, stale };
}

/**
 * Leftovers of versions up to 1.0.24, which unpacked into the system temp directory and copied next to the
 * live directories. Only copies are listed. Their `cbpanel-backup-rollback-*` snapshots are left alone: after
 * an interrupted restore such a snapshot can be the only copy of the previous browser data.
 */
export async function listLegacyLeftovers(dataDir: string, tempDir: string, now = Date.now()): Promise<string[]> {
  const leftovers = (await readDirectoryNames(dataDir))
    .filter((name) => /^(?:browser-data|extensions|extension-artifacts)\.restore-\d+-[a-z0-9]+$/.test(name))
    .map((name) => path.join(dataDir, name));
  for (const name of await readDirectoryNames(tempDir)) {
    if (!/^cbpanel-(?:backup-restore|environment-import|backup-artifact-verify|package-artifact-verify)-[A-Za-z0-9]{6}$/.test(name)) continue;
    const directory = path.join(tempDir, name);
    const stats = await fs.stat(directory).catch(() => undefined);
    // Another panel on this machine may be using a recent one.
    if (stats && now - stats.mtimeMs > 24 * 60 * 60 * 1000) leftovers.push(directory);
  }
  return leftovers;
}

async function readDirectoryNames(directory: string): Promise<string[]> {
  try {
    return (await fs.readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function parseJournal(text: string): RestoreJournal {
  const journal = JSON.parse(text) as RestoreJournal;
  if (journal?.schemaVersion !== 1 || !["publishing", "files-published", "rolling-back"].includes(journal.phase)) {
    throw new Error("Full backup restore journal is invalid.");
  }
  return journal;
}

/** `access` follows links, and a live directory may be one whose target is currently missing. */
async function entryExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeDurably(target: string, text: string): Promise<void> {
  const temporary = `${target}.tmp`;
  const handle = await fs.open(temporary, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await syncHandle(handle);
  } finally {
    await handle.close();
  }
  await renameWithRetry(temporary, target);
  await syncDirectory(path.dirname(target));
}

/** SQLite does not flush the file VACUUM INTO writes. */
async function syncFile(target: string): Promise<void> {
  const handle = await fs.open(target, "r+");
  try {
    await syncHandle(handle);
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(directory, "r");
    await syncHandle(handle);
  } catch (error) {
    // Windows has no directory handles to flush.
    if (process.platform !== "win32" || !["EISDIR", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
