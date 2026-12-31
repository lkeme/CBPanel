import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const LOG_FILE = "xray.log";
const ROTATED_LOG_FILE = "xray.log.1";
/** Per file; with the rotated copy an engine never holds more than twice this on disk. */
const LOG_FILE_LIMIT = 2 * 1024 * 1024;

/**
 * What an engine process leaves on disk, under `xray/instances/<owner>`: the config it is started
 * from, which holds the node's credentials in plain text, and its log. The config exists only while a
 * process reads it. The log stays readable until the environment's next start, its deletion or the
 * next panel start; a temporary check keeps nothing.
 */
export class XrayInstanceFiles {
  constructor(private readonly root: string) {}

  directory(ownerId: string): string {
    return path.join(this.root, safeFileName(ownerId));
  }

  async open(ownerId: string, options: { temporary?: boolean; logLimit?: number } = {}): Promise<XrayInstanceFileSet> {
    const directory = this.directory(ownerId);
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    return new XrayInstanceFileSet(directory, options.temporary === true, options.logLimit ?? LOG_FILE_LIMIT);
  }

  async remove(ownerId: string): Promise<void> {
    await fs.rm(this.directory(ownerId), { recursive: true, force: true, maxRetries: 3 });
  }

  /** Removes every directory whose owner is not live: crashed runs, and what earlier versions never deleted. */
  async sweep(liveOwnerIds: Iterable<string>): Promise<void> {
    const live = new Set([...liveOwnerIds].map(safeFileName));
    const entries = await fs.readdir(this.root).catch(() => [] as string[]);
    for (const entry of entries) {
      if (live.has(entry)) continue;
      await fs.rm(path.join(this.root, entry), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }
}

export class XrayInstanceFileSet {
  /** Unique per instance, so one that is being torn down cannot delete the config of its successor. */
  readonly configPath: string;
  private pending = "";
  private writing?: Promise<void>;
  private logBytes = 0;
  private disposed = false;

  constructor(
    private readonly directory: string,
    private readonly temporary: boolean,
    private readonly logLimit: number,
  ) {
    this.configPath = path.join(directory, `config-${randomUUID()}.json`);
  }

  async writeConfig(config: unknown): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }

  async removeConfig(): Promise<void> {
    await fs.rm(this.configPath, { force: true, maxRetries: 3 }).catch(() => undefined);
  }

  appendLog(text: string): void {
    if (this.disposed) return;
    // A disk slower than the engine's output drops the oldest lines rather than buffering without end.
    this.pending = `${this.pending}${text}`.slice(-this.logLimit);
    this.writing ??= this.drainLog().finally(() => {
      this.writing = undefined;
    });
  }

  /** Call after the process has exited: a pending log write would otherwise bring the directory back. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.writing;
    await this.removeConfig();
    if (this.temporary) await fs.rm(this.directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  private async drainLog(): Promise<void> {
    const logPath = path.join(this.directory, LOG_FILE);
    while (this.pending) {
      const chunk = this.pending;
      this.pending = "";
      const bytes = Buffer.byteLength(chunk);
      try {
        if (this.logBytes > 0 && this.logBytes + bytes > this.logLimit) {
          await fs.rename(logPath, path.join(this.directory, ROTATED_LOG_FILE));
          this.logBytes = 0;
        }
        await fs.appendFile(logPath, chunk, { mode: 0o600 });
        this.logBytes += bytes;
      } catch {
        // The log is a convenience; the engine and the session go on without it.
      }
    }
  }
}

function safeFileName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "instance";
}
