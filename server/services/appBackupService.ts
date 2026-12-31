import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ExtensionEntity } from "../../src/shared/entities";
import {
  APP_BACKUP_KIND,
  APP_BACKUP_SCHEMA_VERSION,
  decodeAppBackupData,
  type AppBackupCounts,
  type AppBackupData,
  type AppBackupManifest,
  type AppBackupOperation,
  type AppBackupOperationResult,
} from "../../src/shared/appBackup";
import { createId, type BrowserProfile, normalizeProfile, nowIso } from "../../src/shared/profile";
import type { PanelRepository } from "../storage/types";
import {
  type ArchiveEntry,
  MAX_ARCHIVE_DATA_BYTES,
  MAX_ARCHIVE_MANIFEST_BYTES,
  USER_ARCHIVE_LIMITS,
  extensionArchiveEntries,
  extractZipArchive,
  jsonArchiveEntry,
  pathExists,
  readJsonArchiveFile,
  writeZipArchive,
} from "./archiveUtils";
import { browserDataArchiveEntries } from "./browserDataArchive";
import {
  DataMutationCoordinator,
  type DataMutationLease,
} from "./dataMutationCoordinator";
import {
  verifyChromeWebStoreCrx3File,
} from "./crx3Verifier";
import {
  preflightExtensionPackage,
  type ExtensionPackageFields,
} from "./extensionPackagePreflight";
import { extensionCommitJournalDir } from "./extensionAcquisitionCommitJournal";
import { validateTransferredExtensionArtifact } from "./extensionArtifactTransferVerifier";
import {
  type ManagedDirectoryName,
  type RestoreRecoveryOutcome,
  RestoreTransaction,
  createWorkDirectory,
  defaultDataWorkDir,
  listLegacyLeftovers,
  listWorkDirectories,
} from "./restoreWorkspace";
import { toPortableExtension } from "../../src/shared/extensionAcquisition";

type AppBackupServiceOptions = {
  repository: PanelRepository;
  browserDataDir: string;
  extensionCacheDir: string;
  extensionRuntimeDir?: string;
  extensionArtifactDir?: string;
  /** Holds unpacked backups and the restore journal; must share a volume with the managed directories. */
  workDir?: string;
  activeEnvironmentIds: () => Set<string>;
  /** Runs synchronously after a restore/rollback commits settings so in-flight derived work can abort. */
  settingsChanged?: (settings: AppBackupData["settings"]) => void;
  /** Serializes settings publication and its rollback with runtime configuration commits. */
  runSettingsMutation?: <T>(run: () => Promise<T>) => Promise<T>;
  mutationCoordinator?: DataMutationCoordinator;
  verifyStoreCrxFileForTesting?: typeof verifyChromeWebStoreCrx3File;
  preflightPackageForTesting?: typeof preflightExtensionPackage;
};

type ExportRequest = {
  outputPath: string;
};

type RestoreRequest = {
  inputPath: string;
};

type PreparedRestore = {
  data: AppBackupData;
  counts: AppBackupCounts;
  warnings: string[];
};

const MANIFEST_ENTRY = "manifest.json";
const DATA_ENTRY = "data.json";

export class AppBackupService {
  private readonly operations = new Map<string, AppBackupOperation>();

  private readonly mutationCoordinator: DataMutationCoordinator;

  private readonly extensionArtifactDir: string;

  private readonly workRoot: string;

  private readonly verifyStoreCrxFile: typeof verifyChromeWebStoreCrx3File;

  private readonly preflightPackage: typeof preflightExtensionPackage;

  constructor(private readonly options: AppBackupServiceOptions) {
    this.mutationCoordinator = options.mutationCoordinator ?? new DataMutationCoordinator();
    this.extensionArtifactDir = options.extensionArtifactDir
      ?? path.join(path.dirname(path.resolve(options.extensionCacheDir)), "extension-artifacts");
    this.workRoot = options.workDir ?? defaultDataWorkDir(options.browserDataDir);
    this.verifyStoreCrxFile = options.verifyStoreCrxFileForTesting ?? verifyChromeWebStoreCrx3File;
    this.preflightPackage = options.preflightPackageForTesting ?? preflightExtensionPackage;
  }

  startExport(request: ExportRequest): AppBackupOperation {
    const lease = this.mutationCoordinator.enter("app-backup");
    const operation = this.createOperation("export", "queued", "Preparing full backup export.");
    void this.runExport(operation.id, request, lease);
    return operation;
  }

  startRestore(request: RestoreRequest): AppBackupOperation {
    const lease = this.mutationCoordinator.enter("app-backup");
    const operation = this.createOperation("restore", "queued", "Preparing full backup restore.");
    void this.runRestore(operation.id, request, lease);
    return operation;
  }

  getOperation(id: string): AppBackupOperation | undefined {
    return this.operations.get(id);
  }

  hasOperationInFlight(): boolean {
    return [...this.operations.values()].some((operation) =>
      operation.status === "queued" || operation.status === "running");
  }

  /**
   * Whether a restore may already have written into the managed directories. `publishFiles` replaces
   * `browser-data` wholesale before `restoreFullBackupData` commits the rows, so between those two steps
   * every directory the restore laid down matches the browser-data prune's definition of an orphan — a
   * prune running then deletes exactly the data being restored. The prune route reads this to refuse.
   *
   * Exports are deliberately absent: they only read, and only the directories registered environments
   * name, which a prune never considers a candidate.
   */
  hasRestoreInFlight(): boolean {
    return [...this.operations.values()].some((operation) =>
      operation.type === "restore" && (operation.status === "queued" || operation.status === "running"));
  }

  async exportToBackup(request: ExportRequest, operationId?: string): Promise<AppBackupOperationResult> {
    const lease = this.mutationCoordinator.enter("app-backup");
    try {
      return await this.exportToBackupInternal(request, operationId);
    } finally {
      lease.release();
    }
  }

  private async exportToBackupInternal(request: ExportRequest, operationId?: string): Promise<AppBackupOperationResult> {
    this.assertNoActiveEnvironment("Stop running environments before exporting a full backup.");
    const outputPath = ensureBackupExtension(path.resolve(request.outputPath));
    const data = await this.options.repository.exportFullBackupData();
    const prepared = await this.buildExportEntries(data, operationId);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await writeZipArchive(outputPath, prepared.entries, (current, total, archivePath) => {
      this.setProgress(operationId, "writing", current, total, `Writing ${archivePath}.`);
    });
    this.setProgress(operationId, "finalizing", prepared.entries.length, prepared.entries.length, "Full backup written.");
    return {
      outputPath,
      counts: prepared.manifest.counts,
      warnings: prepared.warnings,
    };
  }

  async restoreFromBackup(request: RestoreRequest, operationId?: string): Promise<AppBackupOperationResult> {
    const lease = this.mutationCoordinator.enter("app-backup");
    try {
      return await this.restoreFromBackupInternal(request, operationId);
    } finally {
      lease.release();
    }
  }

  private async restoreFromBackupInternal(request: RestoreRequest, operationId?: string): Promise<AppBackupOperationResult> {
    this.assertNoActiveEnvironment("Stop running environments before restoring a full backup.");
    const { pending } = await listWorkDirectories(this.workRoot);
    if (pending.length > 0) throw recoveryRequired(pending[0]!);
    const inputPath = path.resolve(request.inputPath);
    const workDir = await createWorkDirectory(this.workRoot, "restore-");
    let rollbackFailed = false;
    try {
      const prepared = await this.prepareRestore(inputPath, RestoreTransaction.stagingDir(workDir), operationId);
      const publish = async () => {
        this.setProgress(operationId, "snapshot-current", 0, 1, "Snapshotting current app data for rollback.");
        const transaction = await RestoreTransaction.begin(
          workDir,
          this.managedDirectories(),
          prepared.data,
          (targetPath) => this.options.repository.writeSnapshot(targetPath),
        );
        try {
          // Preparation and snapshotting are both asynchronous. Re-read the runtime hold at the publication
          // boundary so a browser that appeared in that interval cannot have its files replaced.
          this.assertNoActiveEnvironment("Stop running environments before restoring a full backup.");
          await this.publishFiles(transaction, operationId);
          this.setProgress(operationId, "restoring-database", 0, prepared.data.environments.length, "Replacing app data.");
          await this.options.repository.restoreFullBackupData(prepared.data);
          this.options.settingsChanged?.(prepared.data.settings);
          await transaction.end();
        } catch (error) {
          try {
            await this.rollbackRestore(transaction);
          } catch (rollbackError) {
            rollbackFailed = true;
            // Anything written on top of the half-restored state would be lost to the recovery.
            this.mutationCoordinator.close("recovery");
            throw recoveryRequired(workDir, new AggregateError([error, rollbackError]));
          }
          throw error;
        }
        this.setProgress(operationId, "finalizing", prepared.data.environments.length, prepared.data.environments.length, "Full backup restored.");
        return {
          inputPath,
          counts: prepared.counts,
          warnings: prepared.warnings,
        };
      };
      return await (this.options.runSettingsMutation ? this.options.runSettingsMutation(publish) : publish());
    } finally {
      if (!rollbackFailed) await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Finishes or undoes a restore that a crash, a kill or a power loss interrupted. Must run before anything
   * reads the database: until then its rows and the managed directories may describe different data.
   * `cleanup` removes what earlier runs left behind and never rejects.
   */
  async recoverInterruptedRestore(): Promise<{ outcome?: RestoreRecoveryOutcome; cleanup: Promise<void> }> {
    const { pending } = await listWorkDirectories(this.workRoot);
    let outcome: RestoreRecoveryOutcome | undefined;
    for (const workDir of pending) {
      try {
        const transaction = await RestoreTransaction.open(workDir, this.managedDirectories());
        if (transaction) outcome = await this.recoverTransaction(transaction);
      } catch (error) {
        throw recoveryRequired(workDir, error);
      }
    }
    // Listed before the server accepts requests, so a restore started meanwhile is never among them.
    const { stale } = await listWorkDirectories(this.workRoot);
    const leftovers = [...stale, ...await listLegacyLeftovers(path.dirname(path.resolve(this.options.browserDataDir)), os.tmpdir())];
    const cleanup = (async () => {
      for (const directory of leftovers) {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
    return { outcome, cleanup };
  }

  private async recoverTransaction(transaction: RestoreTransaction): Promise<RestoreRecoveryOutcome> {
    if (transaction.phase === "files-published") {
      try {
        // The rows may or may not have been committed. Writing the same ones again settles it either way.
        const data = await transaction.readRestoredData();
        await this.options.repository.restoreFullBackupData({
          ...data,
          extensions: data.extensions.map((extension) => this.rebaseRestoredExtension(extension)),
        });
        await transaction.end();
        return "completed";
      } catch {
        // The previous state is still complete on disk; fall back to it.
      }
    }
    await this.rollbackRestore(transaction);
    return "rolled-back";
  }

  /** The data directory may have moved since the rows were prepared, and every path in them lies inside it. */
  private rebaseRestoredExtension(extension: ExtensionEntity): ExtensionEntity {
    const artifactPath = path.join(this.extensionArtifactDir, extension.id, "current.crx");
    return {
      ...extension,
      ...(extension.localPath ? { localPath: path.join(this.options.extensionCacheDir, extension.id) } : {}),
      ...(extension.provenance?.artifact.retained ? { sourceUrl: artifactPath, artifactArchivePath: artifactPath } : {}),
    };
  }

  private async runExport(operationId: string, request: ExportRequest, lease: DataMutationLease): Promise<void> {
    this.markRunning(operationId, "exporting", "Exporting full backup.");
    try {
      const result = await this.exportToBackupInternal(request, operationId);
      this.finishOperation(operationId, "succeeded", "Full backup exported.", result);
    } catch (error) {
      this.finishOperation(operationId, "failed", "Full backup export failed.", undefined, (error as Error).message);
    } finally {
      lease.release();
    }
  }

  private async runRestore(operationId: string, request: RestoreRequest, lease: DataMutationLease): Promise<void> {
    this.markRunning(operationId, "restoring", "Restoring full backup.");
    try {
      const result = await this.restoreFromBackupInternal(request, operationId);
      this.finishOperation(operationId, "succeeded", "Full backup restored.", result);
    } catch (error) {
      this.finishOperation(operationId, "failed", "Full backup restore failed.", undefined, (error as Error).message);
    } finally {
      lease.release();
    }
  }

  private async buildExportEntries(data: AppBackupData, operationId?: string): Promise<{
    entries: ArchiveEntry[];
    manifest: AppBackupManifest;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const entries: ArchiveEntry[] = [];
    // Before the browser data, so that files left out are not hidden behind environments that never ran.
    const extensionEntries = await this.extensionEntries(data.extensions, warnings);
    const browserDataEntries = await this.browserDataEntries(data, warnings);
    const artifactEntries = await this.retainedArtifactEntries(data);
    const manifest: AppBackupManifest = {
      kind: APP_BACKUP_KIND,
      schemaVersion: APP_BACKUP_SCHEMA_VERSION,
      exportedAt: nowIso(),
      containsSecrets: true,
      containsBrowserData: browserDataEntries.count > 0,
      containsExtensions: extensionEntries.count > 0,
      counts: backupCounts(data, browserDataEntries.count, extensionEntries.count),
    };

    const portableData = portableBackupData(data);
    // Decoded the way a restore will, so data that a restore would reject fails here instead.
    validateManifestData(manifest, parseBackupData(structuredClone(portableData)));
    entries.push(jsonArchiveEntry(MANIFEST_ENTRY, manifest, MAX_ARCHIVE_MANIFEST_BYTES));
    entries.push(jsonArchiveEntry(DATA_ENTRY, portableData, MAX_ARCHIVE_DATA_BYTES));
    for (const list of [browserDataEntries.entries, extensionEntries.entries, artifactEntries]) {
      for (const entry of list) entries.push(entry);
    }
    this.setProgress(operationId, "collecting", entries.length, entries.length, "Collected full backup entries.");
    return { entries, manifest, warnings };
  }

  private async browserDataEntries(data: AppBackupData, warnings: string[]): Promise<{ count: number; entries: ArchiveEntry[] }> {
    const entries: ArchiveEntry[] = [];
    let count = 0;
    for (const environment of data.environments) {
      const directory = path.join(this.options.browserDataDir, environment.id);
      if (!(await pathExists(directory))) {
        warnings.push(`Browser data not found for ${environment.name}.`);
        continue;
      }
      const files = await browserDataArchiveEntries(directory, `browser-data/${environment.id}`);
      if (files.length > 0) count += 1;
      for (const file of files) entries.push(file);
    }
    return { count, entries };
  }

  private async extensionEntries(extensions: ExtensionEntity[], warnings: string[]): Promise<{ count: number; entries: ArchiveEntry[] }> {
    const entries: ArchiveEntry[] = [];
    let count = 0;
    for (const extension of extensions) {
      const directory = extension.localPath
        ?? (extension.provenance?.artifact.retained ? undefined : path.join(this.options.extensionCacheDir, extension.id));
      if (!directory || !(await pathExists(directory))) {
        if (extension.installState === "installed") warnings.push(`Extension files not found for ${extension.name}.`);
        continue;
      }
      count += 1;
      for (const file of await extensionArchiveEntries(directory, extension, warnings)) entries.push(file);
    }
    return { count, entries };
  }

  private async retainedArtifactEntries(data: AppBackupData): Promise<ArchiveEntry[]> {
    const extensionById = new Map(data.extensions.map((extension) => [extension.id, extension]));
    const entries: ArchiveEntry[] = [];
    for (const artifact of data.retainedExtensionArtifacts) {
      const extension = extensionById.get(artifact.extensionId);
      if (!extension) throw backupInvalid("Retained extension artifact references an unknown extension.");
      const canonicalPath = path.join(this.extensionArtifactDir, extension.id, "current.crx");
      if (extension.artifactArchivePath !== canonicalPath || extension.sourceUrl !== canonicalPath) {
        throw backupInvalid(`Retained extension path is not canonical for ${extension.name}.`);
      }
      const stats = await fs.lstat(canonicalPath).catch(() => undefined);
      if (!stats?.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
        throw backupInvalid(`Retained extension artifact is missing or linked for ${extension.name}.`);
      }
      const fingerprint = await sha256File(canonicalPath);
      if (fingerprint !== artifact.sha256 || fingerprint !== extension.provenance?.artifact.sha256) {
        throw backupInvalid(`Retained extension artifact fingerprint changed for ${extension.name}.`);
      }
      const validationRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-backup-artifact-verify-"));
      await validateTransferredExtensionArtifact({
        extension,
        artifactPath: canonicalPath,
        expectedSha256: artifact.sha256,
        validationDir: path.join(validationRoot, "unpacked"),
        unpackedRoot: extension.localPath && await pathExists(extension.localPath)
          ? extension.localPath
          : undefined,
        verifyFile: this.verifyStoreCrxFile,
        preflightPackage: this.preflightPackage,
      }).finally(() => fs.rm(validationRoot, { recursive: true, force: true }).catch(() => undefined));
      entries.push({ archivePath: artifact.archivePath, filePath: canonicalPath });
    }
    return entries;
  }

  private async prepareRestore(inputPath: string, stagingDir: string, operationId?: string): Promise<PreparedRestore> {
    this.setProgress(operationId, "extracting", 0, 1, "Extracting full backup.");
    await extractZipArchive(inputPath, stagingDir, "App backup contains an unsafe path.", {
      limits: USER_ARCHIVE_LIMITS,
      onProgress: (current, total) => this.setProgress(operationId, "extracting", current, total, "Extracting full backup."),
    });
    const manifest = parseManifest(await readJsonArchiveFile(path.join(stagingDir, MANIFEST_ENTRY), MAX_ARCHIVE_MANIFEST_BYTES));
    const decodedData = parseBackupData(await readJsonArchiveFile(path.join(stagingDir, DATA_ENTRY), MAX_ARCHIVE_DATA_BYTES));
    validateManifestData(manifest, decodedData);
    const data = normalizeRestoredBackupData(decodedData);
    const browserDataCount = await countExistingDirectories(data.environments.map((environment) => path.join(stagingDir, "browser-data", environment.id)));
    const extensionFileCount = await countExistingDirectories(data.extensions.map((extension) => path.join(stagingDir, "extensions", extension.id)));
    const warnings: string[] = [];
    if (manifest.counts.browserData > browserDataCount) {
      warnings.push("Backup metadata references browser data missing from the archive.");
    }
    if (manifest.counts.runtimeExtensions > extensionFileCount) {
      warnings.push("Backup metadata references extension files missing from the archive.");
    }
    const verifiedData = await validateStagedRetainedArtifacts(
      data,
      stagingDir,
      this.verifyStoreCrxFile,
      this.preflightPackage,
    );
    const restoredData = await this.materializeRestoredExtensionPaths(verifiedData, stagingDir, warnings);
    this.setProgress(operationId, "validating", restoredData.environments.length, restoredData.environments.length, "Validated full backup.");
    return {
      data: restoredData,
      counts: backupCounts(restoredData, browserDataCount, extensionFileCount),
      warnings,
    };
  }

  private async materializeRestoredExtensionPaths(data: AppBackupData, stagingDir: string, warnings: string[]): Promise<AppBackupData> {
    const extensionPaths = new Map<string, string>();
    const retainedIds = new Set(data.retainedExtensionArtifacts.map((artifact) => artifact.extensionId));
    const extensions = data.extensions.map((extension) => {
      const stagedPath = path.join(stagingDir, "extensions", extension.id);
      const restoredPath = path.join(this.options.extensionCacheDir, extension.id);
      if (fsExistsSyncSafe(stagedPath)) {
        extensionPaths.set(extension.id, restoredPath);
        const hasRetainedArtifact = retainedIds.has(extension.id);
        const restoredDirectory = !hasRetainedArtifact;
        if (restoredDirectory && extension.localPath !== restoredPath) {
          // Re-homing into the cache severs a reference-mode dev link and changes the
          // path-derived browser ID, so extension data from before the backup is orphaned.
          warnings.push(
            `Extension ${extension.name} now loads from the restored cache copy instead of ${extension.localPath ?? extension.sourceUrl}.`,
          );
        }
        return {
          ...extension,
          sourceKind: restoredDirectory ? ("managed-snapshot" as const) : ("local-crx" as const),
          sourceUrl: restoredDirectory
            ? ""
            : path.join(this.extensionArtifactDir, extension.id, "current.crx"),
          localPath: restoredPath,
          artifactArchivePath: restoredDirectory
            ? undefined
            : path.join(this.extensionArtifactDir, extension.id, "current.crx"),
          provenance: !restoredDirectory && extension.provenance
            ? {
                ...extension.provenance,
                transfer: { kind: "full-backup-restore" as const, at: nowIso() },
              }
            : extension.provenance,
          directoryMode: undefined,
          installState: "installed" as const,
          lastError: undefined,
        };
      }
      if (retainedIds.has(extension.id)) {
        const artifactArchivePath = path.join(this.extensionArtifactDir, extension.id, "current.crx");
        return {
          ...extension,
          sourceKind: "local-crx" as const,
          sourceUrl: artifactArchivePath,
          artifactArchivePath,
          localPath: undefined,
          installState: "local-missing" as const,
          provenance: extension.provenance
            ? {
                ...extension.provenance,
                transfer: { kind: "full-backup-restore" as const, at: nowIso() },
              }
            : undefined,
          lastError: "Extension unpacked files are missing from the restored backup.",
        };
      }
      if (extension.installState !== "installed" && extension.installState !== "update-available") return extension;
      return {
        ...extension,
        localPath: undefined,
        installState: "local-missing" as const,
        lastError: "Extension files missing from restored backup.",
      };
    });
    // Bound extensions are restored as bindings; their directories are resolved at launch, so nothing
    // here writes a path back onto the profile. `extensionPaths` still feeds the restore warnings above:
    // it is what tells a re-homed reference directory apart from an untouched snapshot.
    const environments = data.environments.map((environment) => ({ ...environment }));
    const runtimeProfilesById = new Map(environments
      .filter((environment) => !environment.deletedAt)
      .map((environment) => [environment.id, environment.runtimeProfile]));

    return {
      ...data,
      extensions,
      environments,
      profiles: data.profiles.map((profile) => runtimeProfilesById.get(profile.id) ?? normalizeProfile(profile)),
    };
  }

  private managedDirectories(): Record<ManagedDirectoryName, string> {
    return {
      "browser-data": this.options.browserDataDir,
      extensions: this.options.extensionCacheDir,
      "extension-artifacts": this.extensionArtifactDir,
      "extension-acquisition-journal": extensionCommitJournalDir(this.options.extensionCacheDir),
    };
  }

  private async publishFiles(transaction: RestoreTransaction, operationId?: string): Promise<void> {
    this.setProgress(operationId, "restoring-files", 0, 3, "Replacing browser data.");
    await transaction.publishDirectory("browser-data");
    this.setProgress(operationId, "restoring-files", 1, 3, "Replacing extension files.");
    await transaction.publishDirectory("extensions");
    this.setProgress(operationId, "restoring-files", 2, 3, "Replacing retained extension artifacts.");
    await transaction.publishDirectory("extension-artifacts");
    // An unfinished extension commit describes the rows and files that were just replaced.
    await transaction.clearDirectory("extension-acquisition-journal");
    await fs.rm(
      this.options.extensionRuntimeDir ?? path.join(path.dirname(this.options.extensionCacheDir), "extension-runtimes"),
      { recursive: true, force: true },
    );
    await transaction.enter("files-published");
    this.setProgress(operationId, "restoring-files", 3, 3, "Runtime files restored.");
  }

  private async rollbackRestore(transaction: RestoreTransaction): Promise<void> {
    // The database is only touched after every directory was published, so before that it needs no undoing.
    const databaseTouched = transaction.phase !== "publishing";
    if (databaseTouched) await transaction.enter("rolling-back");
    await transaction.rollbackDirectories();
    if (databaseTouched) {
      await this.options.repository.restoreSnapshot(transaction.previousDatabasePath);
      this.options.settingsChanged?.(await this.options.repository.getSettings());
    }
    await transaction.end();
  }

  private assertNoActiveEnvironment(message: string): void {
    if (this.options.activeEnvironmentIds().size === 0) return;
    throw Object.assign(new Error(message), { status: 409 });
  }

  private createOperation(type: "export" | "restore", phase: string, message: string): AppBackupOperation {
    const timestamp = nowIso();
    const operation: AppBackupOperation = {
      id: createId("app-backup-operation"),
      type,
      status: "queued",
      phase,
      current: 0,
      total: 0,
      message,
      startedAt: timestamp,
      updatedAt: timestamp,
    };
    this.operations.set(operation.id, operation);
    return operation;
  }

  private markRunning(id: string, phase: string, message: string): void {
    const operation = this.operations.get(id);
    if (!operation) return;
    Object.assign(operation, {
      status: "running",
      phase,
      message,
      updatedAt: nowIso(),
    });
  }

  private setProgress(id: string | undefined, phase: string, current: number, total: number, message: string): void {
    if (!id) return;
    const operation = this.operations.get(id);
    if (!operation) return;
    Object.assign(operation, {
      phase,
      current,
      total,
      message,
      updatedAt: nowIso(),
    });
  }

  private finishOperation(
    id: string,
    status: "succeeded" | "failed",
    message: string,
    result?: AppBackupOperationResult,
    error?: string,
  ): void {
    const operation = this.operations.get(id);
    if (!operation) return;
    Object.assign(operation, {
      status,
      phase: status,
      message,
      result,
      error,
      updatedAt: nowIso(),
    });
  }
}

function parseManifest(input: unknown): AppBackupManifest {
  if (!isRecord(input)) throw Object.assign(new Error("Backup manifest must be an object."), { status: 400 });
  if (input.kind !== APP_BACKUP_KIND) throw Object.assign(new Error("Unsupported app backup kind."), { status: 400 });
  if (input.schemaVersion !== APP_BACKUP_SCHEMA_VERSION) {
    throw Object.assign(new Error("Unsupported app backup schema version."), { status: 400 });
  }
  const counts = isRecord(input.counts) ? input.counts : {};
  return {
    kind: APP_BACKUP_KIND,
    schemaVersion: APP_BACKUP_SCHEMA_VERSION,
    exportedAt: readString(input.exportedAt, "manifest.exportedAt"),
    containsSecrets: true,
    containsBrowserData: input.containsBrowserData === true,
    containsExtensions: input.containsExtensions === true,
    counts: {
      profiles: readNumber(counts.profiles, "manifest.counts.profiles"),
      environments: readNumber(counts.environments, "manifest.counts.environments"),
      trashEnvironments: readNumber(counts.trashEnvironments, "manifest.counts.trashEnvironments"),
      browserData: readNumber(counts.browserData, "manifest.counts.browserData"),
      groups: readNumber(counts.groups, "manifest.counts.groups"),
      tags: readNumber(counts.tags, "manifest.counts.tags"),
      proxies: readNumber(counts.proxies, "manifest.counts.proxies"),
      extensions: readNumber(counts.extensions, "manifest.counts.extensions"),
      retainedExtensionArtifacts: readNumber(counts.retainedExtensionArtifacts, "manifest.counts.retainedExtensionArtifacts"),
      runtimeExtensions: readNumber(counts.runtimeExtensions, "manifest.counts.runtimeExtensions"),
    },
  };
}

function parseBackupData(input: unknown): AppBackupData {
  return decodeAppBackupData(input);
}

function normalizeRestoredBackupData(data: AppBackupData): AppBackupData {
  return {
    ...data,
    profiles: data.profiles.map(withoutSerializedExtensionPaths),
    environments: data.environments.map((environment) => ({
      ...environment,
      runtimeProfile: withoutSerializedExtensionPaths(environment.runtimeProfile),
    })),
    extensions: data.extensions.map(sanitizeTransferredExtension),
  };
}

function portableBackupData(data: AppBackupData): AppBackupData {
  return normalizeRestoredBackupData(data);
}

function sanitizeTransferredExtension(extension: ExtensionEntity): ExtensionEntity {
  if (extension.provenance?.artifact.retained) {
    const archivePath = `extension-artifacts/${extension.id}/current.crx`;
    return {
      ...extension,
      sourceKind: "local-crx",
      sourceUrl: archivePath,
      artifactArchivePath: archivePath,
      localPath: undefined,
      directoryMode: undefined,
    };
  }
  return toPortableExtension(extension, { stripPaths: true });
}

function withoutSerializedExtensionPaths(profile: BrowserProfile): BrowserProfile {
  return {
    ...profile,
    runtime: {
      ...profile.runtime,
      extensionPaths: [],
    },
  };
}

function validateManifestData(manifest: AppBackupManifest, data: AppBackupData): void {
  if (manifest.schemaVersion !== data.schemaVersion) throw schemaVersionMismatch();
  const counts = backupCounts(data, manifest.counts.browserData, manifest.counts.runtimeExtensions);
  for (const key of ["profiles", "environments", "trashEnvironments", "groups", "tags", "proxies", "extensions", "retainedExtensionArtifacts"] as const) {
    if (manifest.counts[key] !== counts[key]) throw backupCountMismatch(key);
  }
}

function schemaVersionMismatch(): Error {
  return Object.assign(new Error("Backup manifest and data schema versions disagree."), { status: 400 });
}

function backupCountMismatch(key: string): Error {
  return Object.assign(new Error(`Backup ${key} count does not match manifest.`), { status: 400 });
}

function backupCounts(data: AppBackupData, browserData: number, runtimeExtensions: number): AppBackupCounts {
  return {
    profiles: data.profiles.length,
    environments: data.environments.filter((environment) => !environment.deletedAt).length,
    trashEnvironments: data.environments.filter((environment) => Boolean(environment.deletedAt)).length,
    browserData,
    groups: data.groups.length,
    tags: data.tags.length,
    proxies: data.proxies.length,
    extensions: data.extensions.length,
    retainedExtensionArtifacts: data.retainedExtensionArtifacts.length,
    runtimeExtensions,
  };
}

async function countExistingDirectories(paths: string[]): Promise<number> {
  let count = 0;
  for (const itemPath of paths) {
    if (await pathExists(itemPath)) count += 1;
  }
  return count;
}

/** Returns the data with every retained extension described by its verified package, not by the archive. */
async function validateStagedRetainedArtifacts(
  data: AppBackupData,
  stagingDir: string,
  verifyFile: typeof verifyChromeWebStoreCrx3File,
  preflightPackage: typeof preflightExtensionPackage,
): Promise<AppBackupData> {
  const extensionById = new Map(data.extensions.map((extension) => [extension.id, extension]));
  const verifiedFields = new Map<string, ExtensionPackageFields>();
  for (const artifact of data.retainedExtensionArtifacts) {
    const extension = extensionById.get(artifact.extensionId);
    if (!extension?.storeIdentity || !extension.provenance || !extension.manifestKey) {
      throw backupInvalid(`Retained extension evidence is incomplete for ${artifact.extensionId}.`);
    }
    if (extension.artifactArchivePath !== artifact.archivePath || extension.sourceUrl !== artifact.archivePath) {
      throw backupInvalid(`Retained extension path disagrees with its portable archive entry for ${artifact.extensionId}.`);
    }
    const stagedPath = path.join(stagingDir, ...artifact.archivePath.split("/"));
    const stats = await fs.lstat(stagedPath).catch(() => undefined);
    if (!stats?.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
      throw backupInvalid(`Retained extension artifact is missing or linked for ${artifact.extensionId}.`);
    }
    if (await sha256File(stagedPath) !== artifact.sha256) {
      throw backupInvalid(`Retained extension artifact fingerprint is invalid for ${artifact.extensionId}.`);
    }
    const validationDir = path.join(stagingDir, ".artifact-validation", artifact.extensionId);
    const unpackedRoot = path.join(stagingDir, "extensions", extension.id);
    verifiedFields.set(extension.id, await validateTransferredExtensionArtifact({
      extension,
      artifactPath: stagedPath,
      expectedSha256: artifact.sha256,
      validationDir,
      unpackedRoot: await pathExists(unpackedRoot) ? unpackedRoot : undefined,
      verifyFile,
      preflightPackage,
    }));
  }
  return {
    ...data,
    extensions: data.extensions.map((extension) => ({ ...extension, ...verifiedFields.get(extension.id) })),
  };
}

async function sha256File(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, "r");
  const hash = createHash("sha256");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function backupInvalid(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: "APP_BACKUP_SCHEMA_INVALID" });
}

function recoveryRequired(workDir: string, cause?: unknown): Error {
  return Object.assign(
    new Error(`An interrupted full backup restore has to be recovered first; restart CBPanel to retry. The previous data is preserved in ${workDir}.`, { cause }),
    { status: 409, code: "APP_BACKUP_RECOVERY_REQUIRED" },
  );
}

function ensureBackupExtension(filePath: string): string {
  return filePath.toLowerCase().endsWith(".cbpb") ? filePath : `${filePath}.cbpb`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw Object.assign(new Error(`${label} must be a non-empty string.`), { status: 400 });
  }
  return value;
}

function readNumber(value: unknown, label: string): number {
  if (!Number.isFinite(value)) {
    throw Object.assign(new Error(`${label} must be a number.`), { status: 400 });
  }
  return Number(value);
}

function fsExistsSyncSafe(itemPath: string): boolean {
  try {
    return Boolean(itemPath) && existsSync(itemPath);
  } catch {
    return false;
  }
}

