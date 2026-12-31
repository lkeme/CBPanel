import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "./renameWithRetry";
import { ZipArchiveReader, ZipArchiveWriter, type ZipEntry } from "./zipArchive";

export type ArchiveEntry = {
  archivePath: string;
  filePath?: string;
  bytes?: Uint8Array;
};

export type ArchiveExtractionLimits = {
  maxArchiveBytes?: number;
  maxEntries?: number;
  maxFileExpandedBytes?: number;
  maxTotalExpandedBytes?: number;
  maxTemporaryDiskBytes?: number;
  temporaryEntryOverheadBytes?: number;
  maxPathBytes?: number;
  maxPathDepth?: number;
  maxTotalPathBytes?: number;
  maxFilesystemNodes?: number;
};

const DEFAULT_EXTRACTION_LIMITS: Required<ArchiveExtractionLimits> = Object.freeze({
  maxArchiveBytes: 256 * 1024 * 1024,
  maxEntries: 50_000,
  maxFileExpandedBytes: 128 * 1024 * 1024,
  maxTotalExpandedBytes: 640 * 1024 * 1024,
  maxTemporaryDiskBytes: 768 * 1024 * 1024,
  temporaryEntryOverheadBytes: 4096,
  maxPathBytes: 1024,
  maxPathDepth: 32,
  maxTotalPathBytes: 32 * 1024 * 1024,
  maxFilesystemNodes: 50_000,
});

const GIB = 1024 * 1024 * 1024;

/**
 * For backups and packages the user picked. The size ceilings only stop nonsense values: extraction is
 * bounded by the free space of the disk it writes to. `writeZipArchive` checks the same limits before it
 * writes, so an export that succeeds is always inside what this build restores.
 */
export const USER_ARCHIVE_LIMITS: Required<ArchiveExtractionLimits> = Object.freeze({
  maxArchiveBytes: 4096 * GIB,
  maxEntries: 1_000_000,
  maxFileExpandedBytes: 4096 * GIB,
  maxTotalExpandedBytes: 4096 * GIB,
  maxTemporaryDiskBytes: 8192 * GIB,
  temporaryEntryOverheadBytes: 4096,
  maxPathBytes: 4096,
  maxPathDepth: 128,
  maxTotalPathBytes: GIB,
  maxFilesystemNodes: 2_000_000,
});

export const MAX_ARCHIVE_MANIFEST_BYTES = 1024 * 1024;
export const MAX_ARCHIVE_DATA_BYTES = 256 * 1024 * 1024;

const TEXT_ENCODER = new TextEncoder();

export function jsonArchiveEntry(archivePath: string, value: unknown, maxBytes: number): ArchiveEntry {
  const bytes = TEXT_ENCODER.encode(`${JSON.stringify(value, null, 2)}\n`);
  if (bytes.byteLength > maxBytes) throw archiveLimitError(`Archive entry ${archivePath} is too large to be restored.`);
  return { archivePath, bytes };
}

export async function directoryArchiveEntries(
  root: string,
  archiveRoot: string,
  /** Receives a path relative to `root` with `/` separators; a directory it rejects is not entered. */
  exclude: (relativePath: string) => boolean = () => false,
): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  await collectDirectoryEntries(path.resolve(root), normalizeArchivePath(archiveRoot), entries, exclude);
  return entries;
}

/**
 * Like `directoryArchiveEntries`, for an extension folder. Its files belong to the extension's developer, so
 * one whose name `writeZipArchive` refuses is left out with a warning instead of blocking the whole archive.
 */
export async function extensionArchiveEntries(
  root: string,
  extension: { id: string; name: string },
  warnings: string[],
): Promise<ArchiveEntry[]> {
  const archiveRoot = `extensions/${extension.id}`;
  const budget = writeBudget(USER_ARCHIVE_LIMITS);
  const entries: ArchiveEntry[] = [];
  const omitted: string[] = [];
  for (const entry of await directoryArchiveEntries(root, archiveRoot)) {
    try {
      addWritablePath(budget, entry.archivePath);
    } catch (error) {
      // Limits are about the archive as a whole; writeZipArchive reports them.
      if ((error as { code?: string }).code !== "ARCHIVE_RESOURCE_LIMIT") {
        omitted.push(JSON.stringify(entry.archivePath.slice(archiveRoot.length + 1)));
        continue;
      }
    }
    entries.push(entry);
  }
  if (omitted.length > 0) {
    const more = omitted.length > 5 ? ` and ${omitted.length - 5} more` : "";
    warnings.push(
      `Left out of extension ${extension.name}, because these file names cannot be restored on every platform: ${omitted.slice(0, 5).join(", ")}${more}.`,
    );
  }
  return entries;
}

export async function writeZipArchive(
  outputPath: string,
  entries: ArchiveEntry[],
  onProgress: (current: number, total: number, archivePath: string) => void,
  options: { limits?: ArchiveExtractionLimits } = {},
): Promise<void> {
  const limits = { ...USER_ARCHIVE_LIMITS, ...(options.limits ?? {}) };
  const budget = writeBudget(limits);
  for (const [index, entry] of entries.entries()) {
    addWritablePath(budget, entry.archivePath);
    if (index % 5000 === 4999) await yieldToEventLoop();
  }
  const tempPath = `${outputPath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let output: FileHandle | undefined;
  try {
    output = await fs.open(tempPath, "wx");
    const writer = new ZipArchiveWriter(output);
    for (const [index, entry] of entries.entries()) {
      onProgress(index + 1, entries.length, entry.archivePath);
      const { expandedSize } = await writer.add(entry.archivePath, entry.filePath
        ? { filePath: entry.filePath, size: (await fs.stat(entry.filePath)).size }
        : { bytes: entry.bytes ?? new Uint8Array() });
      budget.addFile(expandedSize);
    }
    await writer.finish();
    if (writer.bytesWritten > limits.maxArchiveBytes) throw archiveLimitError("Archive exceeds the compressed-byte limit.");
    await syncHandle(output);
    await output.close();
    output = undefined;
    await renameWithRetry(tempPath, outputPath);
  } catch (error) {
    await output?.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Validates every entry of the central directory before the first byte is written, then extracts one file
 * at a time and checks each against its CRC-32. When it rejects, no handle is left open and the caller can
 * remove `outputDir`.
 */
export async function extractZipArchive(
  inputPath: string,
  outputDir: string,
  unsafeMessage: string,
  options: {
    limits?: ArchiveExtractionLimits;
    onProgress?: (current: number, total: number) => void;
    readFreeBytes?: (directory: string) => Promise<number | undefined>;
  } = {},
): Promise<void> {
  const limits = { ...DEFAULT_EXTRACTION_LIMITS, ...(options.limits ?? {}) };
  const extractionRoot = await assertOrdinaryExtractionRoot(outputDir);
  const input = await fs.open(inputPath, "r");
  try {
    if ((await input.stat()).size > limits.maxArchiveBytes) {
      throw archiveLimitError("Archive exceeds the compressed-byte limit.");
    }
    const budget = new ArchiveBudget(limits, unsafeMessage);
    const files = new Map<ZipEntry, string>();
    const archive = await ZipArchiveReader.open(input, (entry) => {
      budget.countEntry();
      if (!isSafeArchivePath(entry.name)) throw Object.assign(new Error(unsafeMessage), { status: 400 });
      assertRegularEntry(entry, unsafeMessage);
      const normalizedName = normalizeArchivePath(entry.name).normalize("NFC");
      budget.registerPath(normalizedName);
      if (!normalizedName || normalizedName.endsWith("/")) return;
      budget.addFile(entry.expandedSize);
      files.set(entry, safeJoin(extractionRoot, normalizedName, unsafeMessage));
    });
    await assertFreeDiskSpace(extractionRoot, budget.temporaryBytes, options.readFreeBytes ?? readFreeBytes);
    const createdDirectories = new Set<string>();
    let current = 0;
    for (const entry of archive.entries) {
      const targetPath = files.get(entry);
      if (!targetPath) continue;
      const directory = path.dirname(targetPath);
      if (!createdDirectories.has(directory)) {
        await fs.mkdir(directory, { recursive: true });
        createdDirectories.add(directory);
      }
      await extractEntry(archive, entry, targetPath);
      current += 1;
      options.onProgress?.(current, files.size);
    }
  } finally {
    await input.close().catch(() => undefined);
  }
}

async function extractEntry(archive: ZipArchiveReader, entry: ZipEntry, targetPath: string): Promise<void> {
  const output = await fs.open(targetPath, "wx");
  let failed = true;
  try {
    await archive.extract(entry, async (chunk) => {
      // appendFile on a handle repeats short writes, which write() leaves to the caller.
      await output.appendFile(chunk);
    });
    failed = false;
  } finally {
    await output.close();
    if (failed) await fs.rm(targetPath, { force: true }).catch(() => undefined);
  }
}

/** One set of rules for both directions, so the writer cannot produce what the reader refuses. */
class ArchiveBudget {
  private entries = 0;

  private expandedBytes = 0;

  private nodes = 0;

  private readonly paths = { totalPathBytes: 0 };

  private readonly pathKinds = new Map<string, "file" | "directory">();

  private readonly portablePaths = new Map<string, string>();

  constructor(
    private readonly limits: Required<ArchiveExtractionLimits>,
    private readonly unsafeMessage: string,
  ) {}

  get temporaryBytes(): number {
    return this.expandedBytes + (this.nodes * this.limits.temporaryEntryOverheadBytes);
  }

  addPath(archivePath: string): void {
    this.countEntry();
    this.registerPath(normalizeArchivePath(archivePath).normalize("NFC"));
  }

  countEntry(): void {
    this.entries += 1;
    if (this.entries > this.limits.maxEntries) throw archiveLimitError("Archive contains too many entries.");
  }

  registerPath(normalizedName: string): void {
    this.nodes += registerArchivePath(
      normalizedName,
      this.pathKinds,
      this.portablePaths,
      this.unsafeMessage,
      this.limits,
      this.paths,
    );
    if (this.nodes > this.limits.maxFilesystemNodes) {
      throw archiveLimitError("Archive expands to too many filesystem nodes.");
    }
  }

  addFile(expandedSize: number): void {
    this.expandedBytes += expandedSize;
    if (
      expandedSize > this.limits.maxFileExpandedBytes
      || this.expandedBytes > this.limits.maxTotalExpandedBytes
      || this.temporaryBytes > this.limits.maxTemporaryDiskBytes
    ) {
      throw archiveLimitError("Archive exceeds the bounded extraction budget.");
    }
  }
}

function writeBudget(limits: Required<ArchiveExtractionLimits>): ArchiveBudget {
  return new ArchiveBudget(limits, "Archive contains two paths that cannot be restored side by side.");
}

function addWritablePath(budget: ArchiveBudget, archivePath: string): void {
  if (archivePath.includes("\\") || archivePath.endsWith("/") || !isSafeArchivePath(archivePath)) {
    throw Object.assign(new Error(`This file name cannot be restored on every platform: ${archivePath}`), {
      status: 400,
      code: "ARCHIVE_ENTRY_UNSUPPORTED",
    });
  }
  try {
    budget.addPath(archivePath);
  } catch (error) {
    (error as Error).message += ` (${archivePath})`;
    throw error;
  }
}

function assertRegularEntry(entry: ZipEntry, unsafeMessage: string): void {
  const fileType = (entry.externalAttributes >>> 16) & 0xf000;
  const isReparsePoint = (entry.externalAttributes & 0x400) !== 0;
  if (isReparsePoint || (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000)) {
    throw Object.assign(new Error(unsafeMessage), { status: 400 });
  }
}

async function readFreeBytes(directory: string): Promise<number | undefined> {
  try {
    const stats = await fs.statfs(directory);
    return stats.bavail * stats.bsize;
  } catch {
    // Some network and virtual filesystems do not report it; a full disk then fails the write itself.
    return undefined;
  }
}

async function assertFreeDiskSpace(
  directory: string,
  requiredBytes: number,
  read: (directory: string) => Promise<number | undefined>,
): Promise<void> {
  const availableBytes = await read(directory);
  if (availableBytes === undefined || availableBytes >= requiredBytes) return;
  const mib = (bytes: number) => `${Math.ceil(bytes / (1024 * 1024))} MB`;
  throw Object.assign(
    new Error(`Not enough free disk space to extract this archive: ${mib(requiredBytes)} needed, ${mib(availableBytes)} available.`),
    { status: 507, code: "ARCHIVE_DISK_SPACE_INSUFFICIENT" },
  );
}

export async function syncHandle(handle: FileHandle): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    // Not every network filesystem implements fsync; one that does still reports a failed write.
    if (!["EINVAL", "ENOTSUP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function archiveLimitError(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: "ARCHIVE_RESOURCE_LIMIT" });
}

async function assertOrdinaryExtractionRoot(root: string): Promise<string> {
  const absolute = path.resolve(root);
  await fs.mkdir(absolute, { recursive: true });
  const stats = await fs.lstat(absolute);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw Object.assign(new Error("Archive extraction root must be an ordinary directory."), { status: 400 });
  }
  // The runner may expose its workspace through a junction, mount point, or subst drive. The root itself
  // is still rejected when it is a link; returning its canonical path lets extraction write through the
  // system mapping without preserving an alias in later path checks.
  return fs.realpath(absolute);
}

function registerArchivePath(
  archivePath: string,
  pathKinds: Map<string, "file" | "directory">,
  portablePaths: Map<string, string>,
  unsafeMessage: string,
  limits: Required<ArchiveExtractionLimits>,
  budget: { totalPathBytes: number },
): number {
  const isDirectory = archivePath.endsWith("/");
  const segments = archivePath.replace(/\/$/, "").split("/");
  let added = 0;
  if (segments.length > limits.maxPathDepth) throw archiveLimitError("Archive path is too deep.");
  let cumulativeBytes = 0;
  for (let index = 1; index <= segments.length; index += 1) {
    cumulativeBytes += Buffer.byteLength(segments[index - 1] ?? "", "utf8") + (index > 1 ? 1 : 0);
    if (cumulativeBytes > limits.maxPathBytes || budget.totalPathBytes + cumulativeBytes > limits.maxTotalPathBytes) {
      throw archiveLimitError("Archive paths exceed the bounded path budget.");
    }
    const candidate = segments.slice(0, index).join("/");
    const kind = index === segments.length && !isDirectory ? "file" : "directory";
    const existing = pathKinds.get(candidate);
    if (existing && (existing !== kind || index === segments.length)) {
      throw Object.assign(new Error(unsafeMessage), { status: 400 });
    }
    const portableKey = candidate.toLowerCase();
    const portableExisting = portablePaths.get(portableKey);
    if (portableExisting && portableExisting !== candidate) {
      throw Object.assign(new Error(unsafeMessage), { status: 400 });
    }
    if (!existing) {
      pathKinds.set(candidate, kind);
      portablePaths.set(portableKey, candidate);
      added += 1;
    }
  }
  budget.totalPathBytes += cumulativeBytes;
  return added;
}

export async function readJsonArchiveFile(filePath: string, maxBytes: number): Promise<unknown> {
  try {
    const stats = await fs.lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxBytes) {
      throw new Error("JSON archive entry exceeds its bounded size or is not a regular file");
    }
    const bytes = await fs.readFile(filePath);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text = decoder.decode(bytes);
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (error) {
    throw Object.assign(new Error(`Invalid package JSON ${path.basename(filePath)}: ${(error as Error).message}`), { status: 400 });
  }
}

/** Moves a staged directory into place; both sides are expected to share a volume. */
export async function moveDirectory(source: string, target: string): Promise<void> {
  if (await pathExists(target)) {
    throw Object.assign(new Error(`Import target already exists: ${target}`), { status: 409 });
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await renameWithRetry(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.cp(source, target, { recursive: true, force: false });
  }
}

export async function pathExists(itemPath: string): Promise<boolean> {
  try {
    await fs.access(itemPath);
    return true;
  } catch {
    return false;
  }
}

export function normalizeArchivePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isSafeArchivePath(relativePath: string): boolean {
  const rawPath = relativePath.replace(/\\/g, "/");
  // `c:x` is drive-relative, not absolute, so path.isAbsolute misses it while path.resolve still
  // sends it to that drive's working directory. Any single-letter drive spec is rejected outright.
  if (rawPath.startsWith("/") || path.isAbsolute(relativePath) || /^[a-z]:/i.test(rawPath)) return false;
  const normalizedPath = normalizeArchivePath(relativePath);
  if (!normalizedPath || normalizedPath.startsWith("/") || path.isAbsolute(normalizedPath)) return false;
  if (/[\u0000-\u001f\u007f]/.test(normalizedPath)) return false;
  // A leading `./` (or the root marker `.`) is a conventional ZIP spelling and
  // remains contained after path.resolve. Interior dot segments are rejected.
  if (normalizedPath === ".") return true;
  const withoutLeadingDot = normalizedPath.startsWith("./") ? normalizedPath.slice(2) : normalizedPath;
  // A single trailing slash marks a directory entry and denotes the same path as the name without it.
  // Interior empty segments stay rejected: `a//b` is a malformed name, not a directory marker.
  return !withoutLeadingDot.replace(/\/$/, "").split("/").some((part) => (
    part === ".."
    || part === "."
    || part === ""
    || part.includes(":")
    || /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  ));
}

/**
 * Resolves an archive entry to an absolute path under `root`, or throws. The name check alone is not
 * enough — only comparing resolved paths proves containment — so every extraction goes through here
 * rather than trusting the archive library to normalize hostile names for us.
 */
export function safeJoin(root: string, relativePath: string, unsafeMessage: string): string {
  if (!isSafeArchivePath(relativePath)) {
    throw Object.assign(new Error(unsafeMessage), { status: 400 });
  }
  const targetPath = path.resolve(root, relativePath);
  const rootPath = path.resolve(root);
  const comparableTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const comparableRoot = process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
  if (comparableTarget !== comparableRoot && !comparableTarget.startsWith(`${comparableRoot}${path.sep}`)) {
    throw Object.assign(new Error(unsafeMessage), { status: 400 });
  }
  return targetPath;
}

async function collectDirectoryEntries(
  current: string,
  archiveRoot: string,
  entries: ArchiveEntry[],
  exclude: (relativePath: string) => boolean,
  prefix = "",
): Promise<void> {
  const dirents = await fs.readdir(current, { withFileTypes: true });
  for (const dirent of dirents) {
    const filePath = path.join(current, dirent.name);
    // Keep each entry name intact for validation, including literal backslashes.
    const relative = prefix + dirent.name;
    if (exclude(relative)) continue;
    if (dirent.isDirectory()) {
      await collectDirectoryEntries(filePath, archiveRoot, entries, exclude, `${relative}/`);
    } else if (dirent.isFile()) {
      entries.push({ archivePath: `${archiveRoot}/${relative}`, filePath });
    }
  }
}
