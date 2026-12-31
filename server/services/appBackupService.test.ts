import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { unzipSync, zipSync } from "fflate";
import { APP_BACKUP_KIND } from "../../src/shared/appBackup";
import { defaultProfile } from "../../src/shared/profile";
import { SqlitePanelRepository } from "../storage/sqliteStore";
import { createSyntheticStoreCrx3 } from "../testing/crx3Fixture";
import { AppBackupService } from "./appBackupService";
import { BinaryService } from "./binaryService";
import { createCrx3VerifierForTesting } from "./crx3Verifier";
import { ExtensionAcquisitionService } from "./extensionAcquisitionService";
import type { ExtensionProviderRegistry } from "./extensionProviders/providerRegistry";
import type { CatalogSearchPage, CatalogSearchProvider } from "./extensionProviders/types";
import { ExtensionService } from "./extensionService";
import { fingerprintManifest } from "./extensionPackagePreflight";
import { fingerprintStagedExtensionTree } from "./boundedZipAnalyzer";
import { DataMutationCoordinator } from "./dataMutationCoordinator";
import { RestoreTransaction, createWorkDirectory } from "./restoreWorkspace";

test("restores and their rollback invalidate old private connection tests without changing credentials", async () => {
  for (const failPublication of [false, true]) {
    const directory = await makeTempDir();
    const repository = new SqlitePanelRepository({ dataDir: directory });
    const originalEnv = { ...process.env };
    const loadCloakBrowser = async () => ({ binaryInfo: () => ({ version: null, binaryPath: null, cacheDir: null, installed: false, platform: "windows-x64", downloadUrl: "" }), ensureBinary: async () => "", clearCache: () => {}, validateLicense: async () => null });
    let releaseNetwork!: () => void, networkStarted!: () => void, releasePublication!: () => void, publicationStarted!: () => void;
    const networkGate = new Promise<void>((resolve) => { releaseNetwork = resolve; });
    const started = new Promise<void>((resolve) => { networkStarted = resolve; });
    const publicationGate = new Promise<void>((resolve) => { releasePublication = resolve; });
    const publishing = new Promise<void>((resolve) => { publicationStarted = resolve; });
    let token = "retained-token", credentialWrites = 0;
    const oldCheck = { checkedAt: new Date().toISOString(), currentVersion: "155.0.8059.39.1", latestVersion: "156.0.8078.47.1", updateAvailable: true };
    const binary = new BinaryService({
      dataDir: directory, portable: false,
      readSettings: () => repository.getSettings(), saveSettings: (patch) => repository.saveSettings(patch),
      loadCloakBrowser,
      readPrivateToken: async () => token, savePrivateToken: async (value) => { token = value; credentialWrites += 1; },
      fetchImpl: async () => { networkStarted(); await networkGate; return Response.json([]); },
    });
    const backup = new AppBackupService({
      repository, browserDataDir: path.join(directory, "browser-data"), extensionCacheDir: path.join(directory, "extensions"), activeEnvironmentIds: () => new Set(),
      runSettingsMutation: (run) => binary.runExternalSettingsMutation(async () => { publicationStarted(); await publicationGate; return run(); }),
    });
    try {
      await repository.saveSettings({ binary: { privateRepositoryUrl: "https://github.com/owner/backup", lastUpdateCheck: oldCheck } });
      const backupPath = path.join(directory, "settings.cbpb");
      await backup.exportToBackup({ outputPath: backupPath });
      await repository.saveSettings({ binary: { privateRepositoryUrl: "https://github.com/owner/current" } });
      const testing = assert.rejects(binary.testPrivateConfiguration("https://github.com/owner/stale", "stale-token"), { code: "PRIVATE_CONFIGURATION_CHANGED", status: 409 });
      await started;
      if (failPublication) {
        const restore = repository.restoreFullBackupData.bind(repository);
        let first = true;
        repository.restoreFullBackupData = async (data) => {
          await restore(data);
          if (first) { first = false; throw new Error("fixture publication failure"); }
        };
      }
      const restoring = backup.restoreFromBackup({ inputPath: backupPath });
      const restored = failPublication ? assert.rejects(restoring, /fixture publication failure/) : restoring;
      await publishing;
      releaseNetwork();
      assert.equal(token, "retained-token");
      assert.equal((await binary.readPublicInfo()).core.update, undefined, "a poll must not reload an invalidated persisted check while publication is pending");
      releasePublication();
      await restored;
      await testing;
      assert.equal((await repository.getSettings()).binary.privateRepositoryUrl, `https://github.com/owner/${failPublication ? "current" : "backup"}`);
      assert.equal(token, "retained-token");
      assert.equal(credentialWrites, 0);
      const storedCheck = (await repository.getSettings()).binary.lastUpdateCheck;
      assert.equal(storedCheck?.latestVersion, failPublication ? oldCheck.latestVersion : undefined);
      assert.equal(storedCheck?.checkedAt, failPublication ? oldCheck.checkedAt : undefined);
      if (!failPublication) {
        assert.equal((await binary.readPublicInfo()).core.update, undefined);
        const reopened = new BinaryService({ dataDir: directory, portable: false, readSettings: () => repository.getSettings(), loadCloakBrowser });
        assert.equal((await reopened.readPublicInfo()).core.update, undefined);
      }
    } finally {
      releaseNetwork(); releasePublication(); repository.close();
      for (const key of Object.keys(process.env)) if (key.startsWith("CLOAKBROWSER_")) delete process.env[key];
      for (const [key, value] of Object.entries(originalEnv)) if (key.startsWith("CLOAKBROWSER_")) process.env[key] = value;
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
});

test("a failed restore rolls back to the settings committed immediately before its configuration lease", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  let token = "original-token";
  const binary = new BinaryService({
    dataDir: directory, portable: false, readSettings: () => repository.getSettings(), saveSettings: (patch) => repository.saveSettings(patch),
    readPrivateToken: async () => token, savePrivateToken: async (value) => { token = value; }, fetchImpl: async () => Response.json([]),
  });
  const backup = new AppBackupService({
    repository, browserDataDir: path.join(directory, "browser-data"), extensionCacheDir: path.join(directory, "extensions"), activeEnvironmentIds: () => new Set(),
    runSettingsMutation: async (run) => {
      // This successful transaction can be queued ahead of restore while its archive is prepared.
      await binary.testPrivateConfiguration("https://github.com/owner/committed", "committed-token");
      return binary.runExternalSettingsMutation(run);
    },
  });
  try {
    await repository.saveSettings({ binary: { privateRepositoryUrl: "https://github.com/owner/snapshot" } });
    const backupPath = path.join(directory, "before-commit.cbpb");
    await backup.exportToBackup({ outputPath: backupPath });
    const restore = repository.restoreFullBackupData.bind(repository);
    let first = true;
    repository.restoreFullBackupData = async (data) => {
      await restore(data);
      if (first) { first = false; throw new Error("fixture publication failure"); }
    };
    await assert.rejects(backup.restoreFromBackup({ inputPath: backupPath }), /fixture publication failure/);
    assert.equal((await repository.getSettings()).binary.privateRepositoryUrl, "https://github.com/owner/committed");
    assert.equal(token, "committed-token");
  } finally { repository.close(); await fs.rm(directory, { recursive: true, force: true }); }
});

test("schema-v2 backup round-trips retained verified CRX evidence with receiving-root paths", async () => {
  const sourceDirectory = await makeTempDir();
  const sourceRepository = new SqlitePanelRepository({ dataDir: sourceDirectory });
  const fixture = createSyntheticStoreCrx3({
    name: "Portable Backup Extension",
    version: "4.0.0",
    permissions: ["storage"],
    hostPermissions: [],
  });
  const manifest = {
    manifest_version: 3,
    name: "Portable Backup Extension",
    version: "4.0.0",
    permissions: ["storage"],
    host_permissions: [],
    background: { service_worker: "worker.js" },
  };
  const extensionId = "portable-backup-extension";
  const extensionRoot = path.join(sourceDirectory, "extensions", extensionId);
  await fs.mkdir(extensionRoot, { recursive: true });
  await fs.writeFile(
    path.join(extensionRoot, "manifest.json"),
    `${JSON.stringify({ ...manifest, key: fixture.developerSpkiBase64 }, null, 2)}\n`,
    "utf8",
  );
  await fs.writeFile(path.join(extensionRoot, "worker.js"), "chrome.runtime.onInstalled.addListener(() => undefined);", "utf8");
  const artifactPath = path.join(sourceDirectory, "extension-artifacts", extensionId, "current.crx");
  await fs.mkdir(path.dirname(artifactPath), { recursive: true });
  await fs.writeFile(artifactPath, fixture.bytes);
  const sha256 = createHash("sha256").update(fixture.bytes).digest("hex");
  const manifestSha256 = fingerprintManifest(manifest);
  const treeSha256 = (await fingerprintStagedExtensionTree(extensionRoot)).sha256;
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  await sourceRepository.createExtension({
    id: extensionId,
    name: manifest.name,
    sourceKind: "local-crx",
    sourceUrl: artifactPath,
    storeId: fixture.storeId,
    storeUrl: `https://chromewebstore.google.com/detail/${fixture.storeId}`,
    storeIdentity: {
      namespace: "chrome-web-store",
      storeId: fixture.storeId,
      listingUrl: `https://chromewebstore.google.com/detail/${fixture.storeId}`,
    },
    provenance: {
      schemaVersion: 1,
      artifact: {
        providerId: "chrome-web-store",
        finalByteHost: "clients2.googleusercontent.com",
        fetchedAt: "2026-08-26T00:00:01.000Z",
        format: "crx3",
        size: fixture.bytes.byteLength,
        sha256,
        retained: true,
      },
      verification: {
        level: "cws-publisher-verified",
        verifiedAt: "2026-08-26T00:00:02.000Z",
        proofDerivedStoreId: fixture.storeId,
        developerKeySha256: fixture.developerSpkiSha256,
        publisherKeySha256: fixture.publisherSpkiSha256,
        publisherTrustRootId: "cbpanel-test-only-cws",
        publisherTrustRootVersion: 0,
        manifestSha256,
        treeSha256,
      },
    },
    artifactArchivePath: artifactPath,
    updateProviderId: "chrome-web-store",
    updateState: { status: "idle" },
    version: manifest.version,
    manifestVersion: 3,
    permissions: ["storage"],
    hostPermissions: [],
    optionalPermissions: [],
    optionalHostPermissions: [],
    permissionRisks: [],
    installState: "installed",
    updatePolicy: "auto",
    sha256,
    manifestSha256,
    localPath: extensionRoot,
    manifestKey: fixture.developerSpkiBase64,
  });
  const backupPath = path.join(sourceDirectory, "portable.cbpb");
  await makeService(sourceDirectory, sourceRepository, new Set(), undefined, verifier.verifyFile)
    .exportToBackup({ outputPath: backupPath });
  const archive = unzipSync(await fs.readFile(backupPath));
  const serialized = JSON.parse(Buffer.from(archive["data.json"]).toString("utf8"));
  assert.equal(serialized.schemaVersion, 2);
  assert.equal(serialized.extensions[0].artifactArchivePath, `extension-artifacts/${extensionId}/current.crx`);
  assert.equal(serialized.extensions[0].localPath, undefined);
  assert.equal(JSON.stringify(serialized.extensions[0]).includes(sourceDirectory), false);
  const targetDirectory = await makeTempDir();
  const targetRepository = new SqlitePanelRepository({ dataDir: targetDirectory });
  await makeService(targetDirectory, targetRepository, new Set(), undefined, verifier.verifyFile)
    .restoreFromBackup({ inputPath: backupPath });
  const restored = await targetRepository.getExtension(extensionId);
  assert.equal(restored?.artifactArchivePath, path.join(targetDirectory, "extension-artifacts", extensionId, "current.crx"));
  assert.equal(restored?.sourceUrl, restored?.artifactArchivePath);
  assert.equal(restored?.localPath, path.join(targetDirectory, "extensions", extensionId));
  assert.equal(restored?.provenance?.verification.developerKeySha256, fixture.developerSpkiSha256);
  assert.equal(JSON.stringify(restored).includes(sourceDirectory), false);
  targetRepository.close();

  await fs.rm(extensionRoot, { recursive: true, force: true });
  const artifactOnlyBackupPath = path.join(sourceDirectory, "artifact-only.cbpb");
  await makeService(sourceDirectory, sourceRepository, new Set(), undefined, verifier.verifyFile)
    .exportToBackup({ outputPath: artifactOnlyBackupPath });
  const artifactOnlyArchive = unzipSync(await fs.readFile(artifactOnlyBackupPath));
  assert.equal(Boolean(artifactOnlyArchive[`extensions/${extensionId}/manifest.json`]), false);
  assert.ok(artifactOnlyArchive[`extension-artifacts/${extensionId}/current.crx`]);
  const artifactOnlyDirectory = await makeTempDir();
  const artifactOnlyRepository = new SqlitePanelRepository({ dataDir: artifactOnlyDirectory });
  await makeService(artifactOnlyDirectory, artifactOnlyRepository, new Set(), undefined, verifier.verifyFile)
    .restoreFromBackup({ inputPath: artifactOnlyBackupPath });
  const missing = await artifactOnlyRepository.getExtension(extensionId);
  assert.equal(missing?.installState, "local-missing");
  assert.equal(missing?.localPath, undefined);
  const localReinstall = new ExtensionService({
    repository: artifactOnlyRepository,
    extensionCacheDir: path.join(artifactOnlyDirectory, "extensions"),
    extensionArtifactDir: path.join(artifactOnlyDirectory, "extension-artifacts"),
    extensionAcquisitionDir: path.join(artifactOnlyDirectory, "extension-acquisitions"),
    verifyStoreCrxFileForTesting: verifier.verifyFile,
  });
  await localReinstall.initialize();
  assert.equal((await localReinstall.reinstall(extensionId)).installState, "installed");
  artifactOnlyRepository.close();
  sourceRepository.close();
});

test("schema-v1 backups are rejected as unsupported", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.createProfile({ name: "Versioned Backup" });
  const backupPath = path.join(directory, "legacy-v1.cbpb");
  await makeService(directory, repository).exportToBackup({ outputPath: backupPath });
  repository.close();

  const entries = unzipSync(await fs.readFile(backupPath));
  const manifest = JSON.parse(Buffer.from(entries["manifest.json"]).toString("utf8"));
  manifest.schemaVersion = 1;
  entries["manifest.json"] = Buffer.from(JSON.stringify(manifest));
  await fs.writeFile(backupPath, zipSync(entries));

  const targetDirectory = await makeTempDir();
  const targetRepository = new SqlitePanelRepository({ dataDir: targetDirectory });
  await assert.rejects(
    makeService(targetDirectory, targetRepository).restoreFromBackup({ inputPath: backupPath }),
    (error) => {
      assert.equal((error as { status?: number }).status, 400);
      assert.match((error as Error).message, /Unsupported app backup schema version/);
      return true;
    },
  );
  targetRepository.close();
});

test("app backup export and restore replaces app data, browser data, and extension files", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const profile = await repository.createProfile({
    name: "Backup Env",
    group: "Backup Group",
    tags: ["backup"],
    proxy: {
      ...defaultProfile().proxy,
      enabled: true,
      host: "local.example.test",
      port: "8800",
    },
  });
  const proxy = await repository.createProxy({
    name: "Library Proxy",
    scheme: "http",
    host: "proxy.example.test",
    port: "8080",
    username: "user",
    password: "secret",
  });
  await repository.updateEnvironment(profile.id, { proxyId: proxy.id });
  const extensionDir = await writeExtensionDirectory(directory, "source-extension");
  const extension = await repository.createExtension({
    name: "Backup Extension",
    sourceKind: "local-directory",
    sourceUrl: extensionDir,
    version: "1.0.0",
    manifestVersion: 3,
    permissions: ["storage"],
    installState: "installed",
    localPath: extensionDir,
    sha256: "b".repeat(64),
  });
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  const lifecycleRevision = (await repository.listEnvironmentExtensionBindings(profile.id))[0]?.lifecycleRevision;
  assert.ok(lifecycleRevision);
  await fs.mkdir(path.join(directory, "browser-data", profile.id), { recursive: true });
  await fs.writeFile(path.join(directory, "browser-data", profile.id, "Cookies"), "cookie-db", "utf8");
  await fs.mkdir(path.join(directory, "extension-runtimes", profile.id, extension.id), { recursive: true });
  await fs.writeFile(path.join(directory, "extension-runtimes", profile.id, extension.id, "sentinel"), "derived", "utf8");
  const backupPath = path.join(directory, "backup.cbpb");

  const exported = await service.exportToBackup({ outputPath: backupPath });
  assert.equal(exported.counts.environments, 1);
  assert.equal(exported.counts.browserData, 1);
  assert.equal(exported.counts.runtimeExtensions, 1);
  const exportedEntries = unzipSync(await fs.readFile(backupPath));
  assert.equal(Object.keys(exportedEntries).some((entry) => entry.startsWith("extension-runtimes/")), false);
  const exportedData = JSON.parse(Buffer.from(exportedEntries["data.json"]).toString("utf8")) as {
    extensions: Array<{ sourceKind?: string; sourceUrl?: string; localPath?: string; directoryMode?: string }>;
  };
  assert.equal(exportedData.extensions[0]?.sourceKind, "managed-snapshot");
  assert.equal(exportedData.extensions[0]?.sourceUrl, "");
  assert.equal(exportedData.extensions[0]?.localPath, undefined);
  assert.equal(exportedData.extensions[0]?.directoryMode, undefined);

  await repository.createProfile({ name: "Will Be Removed" });
  await fs.rm(path.join(directory, "browser-data", profile.id), { recursive: true, force: true });
  await fs.rm(extensionDir, { recursive: true, force: true });
  await fs.mkdir(path.join(directory, "browser-data", "junk"), { recursive: true });
  await fs.writeFile(path.join(directory, "browser-data", "junk", "file"), "junk", "utf8");
  await fs.mkdir(path.join(directory, "extension-runtimes", "stale-environment", "stale-extension"), { recursive: true });

  const restored = await service.restoreFromBackup({ inputPath: backupPath });

  assert.equal(restored.counts.environments, 1);
  assert.equal(await fileExists(path.join(directory, "browser-data", profile.id, "Cookies")), true);
  assert.equal(await fileExists(path.join(directory, "browser-data", "junk", "file")), false);
  assert.equal(await fileExists(path.join(directory, "extensions", extension.id, "manifest.json")), true);
  const restoredProfiles = await repository.listProfiles();
  const restoredEnvironment = await repository.getEnvironment(profile.id);
  const restoredProfile = await repository.getProfile(profile.id);
  const restoredProxy = (await repository.listProxies({ includeSecrets: true })).find((item) => item.id === proxy.id);
  const restoredExtension = (await repository.listExtensions()).find((item) => item.id === extension.id);
  assert.deepEqual(restoredProfiles.map((item) => item.name), ["Backup Env"]);
  assert.equal(restoredEnvironment?.proxyId, proxy.id);
  assert.equal(restoredProxy?.password, "secret");
  assert.equal(restoredExtension?.localPath, path.join(directory, "extensions", extension.id));
  assert.equal(restoredExtension?.sourceKind, "managed-snapshot");
  assert.equal(restoredExtension?.sourceUrl, "");
  assert.equal(restoredExtension?.directoryMode, undefined);
  // Extension directories are a launch input resolved from the binding table, not a stored field: the
  // restore has to bring back the binding, and the profile must stay free of a stale path.
  assert.deepEqual(restoredEnvironment?.extensionIds, [extension.id]);
  assert.deepEqual(restoredEnvironment?.runtimeProfile.runtime.extensionPaths, []);
  assert.deepEqual(restoredProfile?.runtime.extensionPaths, []);
  assert.equal(
    (await repository.listEnvironmentExtensionBindings(profile.id))[0]?.lifecycleRevision,
    lifecycleRevision,
  );
  assert.equal(await fileExists(path.join(directory, "extension-runtimes", "stale-environment")), false);

  repository.close();
});

test("app backup restore warns that a reference-mode extension is re-homed into the cache", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const profile = await repository.createProfile({ name: "Reference Env" });
  const extensionDir = path.join(directory, "dev-extension");
  await fs.mkdir(extensionDir, { recursive: true });
  await fs.writeFile(
    path.join(extensionDir, "manifest.json"),
    `${JSON.stringify({ manifest_version: 3, name: "Dev Extension", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  const extension = await repository.createExtension({
    name: "Dev Extension",
    sourceKind: "local-directory",
    sourceUrl: extensionDir,
    localPath: extensionDir,
    directoryMode: "reference",
    installState: "installed",
  });
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  const backupPath = path.join(directory, "reference.cbpb");
  await service.exportToBackup({ outputPath: backupPath });

  const restored = await service.restoreFromBackup({ inputPath: backupPath });
  const restoredExtension = (await repository.listExtensions()).find((item) => item.id === extension.id);

  assert.equal(restoredExtension?.sourceKind, "managed-snapshot");
  assert.equal(restoredExtension?.sourceUrl, "");
  assert.equal(restoredExtension?.directoryMode, undefined);
  assert.equal(restoredExtension?.localPath, path.join(directory, "extensions", extension.id));
  assert.equal(restored.warnings.some((warning) => warning.includes("Dev Extension")), true);
  const extensionService = new ExtensionService({
    repository,
    extensionCacheDir: path.join(directory, "extensions"),
    browserDataDir: path.join(directory, "browser-data"),
  });
  const ensured = await extensionService.ensureExtensionsInstalled(profile.id);
  assert.deepEqual(ensured.paths, [path.join(directory, "extensions", extension.id)]);
  assert.match(ensured.warnings[0]?.reason ?? "", /固定扩展身份/);

  repository.close();
});

test("app backup restore publishes replaced canonical acquisition settings to in-flight gates", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.saveSettings({
    extensionAcquisition: {
      artifactProviderId: "chrome-web-store",
      crxsosoDisclosureVersionAccepted: 0,
    },
  });
  const backupPath = path.join(directory, "disabled-search.cbpb");
  await makeService(directory, repository).exportToBackup({ outputPath: backupPath });
  await repository.saveSettings({
    extensionAcquisition: {
      artifactProviderId: "crxsoso",
      crxsosoDisclosureVersionAccepted: 1,
    },
  });
  let notifySearchStarted: (() => void) | undefined;
  const searchStarted = new Promise<void>((resolve) => {
    notifySearchStarted = resolve;
  });
  const catalogProvider: CatalogSearchProvider = {
    id: "crxsoso",
    search: async (_input, signal): Promise<CatalogSearchPage> => {
      notifySearchStarted?.();
      return await new Promise<CatalogSearchPage>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  const providerRegistry: Pick<ExtensionProviderRegistry, "catalog" | "artifactOffers"> = {
    catalog: () => catalogProvider,
    artifactOffers: () => [],
  };
  const acquisition = new ExtensionAcquisitionService({
    readSettings: () => repository.getSettings(),
    providerRegistry,
  });
  const notifications: Array<{ provider: string; disclosure: number }> = [];
  const restore = makeService(directory, repository, new Set(), (settings) => {
    notifications.push({
      provider: settings.extensionAcquisition.artifactProviderId,
      disclosure: settings.extensionAcquisition.crxsosoDisclosureVersionAccepted,
    });
    acquisition.settingsChanged(settings);
  });

  const searchRejected = assert.rejects(
    acquisition.search({ query: "tampermonkey" }),
    (error: unknown) => (error as { code?: string }).code === "CATALOG_DISCLOSURE_REQUIRED",
  );
  await searchStarted;

  await restore.restoreFromBackup({ inputPath: backupPath });
  await searchRejected;

  assert.deepEqual(notifications, [{ provider: "chrome-web-store", disclosure: 0 }]);
  assert.equal((await repository.getSettings()).extensionAcquisition.artifactProviderId, "chrome-web-store");
  repository.close();
});

test("app backup export blocks active environments", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Running Backup Env" });
  const service = makeService(directory, repository, new Set([profile.id]));

  await assert.rejects(
    service.exportToBackup({ outputPath: path.join(directory, "blocked.cbpb") }),
    (error) => {
      assert.equal((error as { status?: number }).status, 409);
      assert.match((error as Error).message, /running environments/i);
      return true;
    },
  );

  repository.close();
});

test("app backup restore rejects unsafe archive paths", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const backupPath = path.join(directory, "unsafe.cbpb");
  await fs.writeFile(backupPath, zipSync({
    "/absolute-path.txt": Buffer.from("unsafe"),
    "manifest.json": Buffer.from(JSON.stringify({
      kind: APP_BACKUP_KIND,
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      containsSecrets: true,
      containsBrowserData: false,
      containsExtensions: false,
      counts: {
        profiles: 0,
        environments: 0,
        trashEnvironments: 0,
        browserData: 0,
        groups: 0,
        tags: 0,
        proxies: 0,
        extensions: 0,
        extensionSources: 0,
        runtimeExtensions: 0,
      },
    })),
    "data.json": Buffer.from(JSON.stringify({
      schemaVersion: 1,
      settings: {},
      profiles: [],
      environments: [],
      groups: [],
      tags: [],
      proxies: [],
      extensions: [],
      extensionSources: [],
    })),
  }));

  await assert.rejects(
    service.restoreFromBackup({ inputPath: backupPath }),
    (error) => {
      assert.equal((error as { status?: number }).status, 400);
      assert.match((error as Error).message, /unsafe path/);
      return true;
    },
  );

  repository.close();
});

test("app backup restore rechecks runtime holds immediately before publishing restored files", async (context) => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Restore Publication Race" });
  await fs.mkdir(path.join(directory, "browser-data", profile.id), { recursive: true });
  await fs.writeFile(path.join(directory, "browser-data", profile.id, "sentinel"), "backup", "utf8");
  const backupPath = path.join(directory, "race.cbpb");
  await makeService(directory, repository).exportToBackup({ outputPath: backupPath });
  await fs.writeFile(path.join(directory, "browser-data", profile.id, "sentinel"), "current", "utf8");
  let holdReads = 0;
  const restore = new AppBackupService({
    repository,
    browserDataDir: path.join(directory, "browser-data"),
    extensionCacheDir: path.join(directory, "extensions"),
    extensionRuntimeDir: path.join(directory, "extension-runtimes"),
    activeEnvironmentIds: () => (++holdReads >= 2 ? new Set([profile.id]) : new Set()),
  });
  let databaseRestoreCalls = 0;
  context.mock.method(repository, "restoreFullBackupData", async () => {
    databaseRestoreCalls += 1;
  });

  await assert.rejects(
    restore.restoreFromBackup({ inputPath: backupPath }),
    (error) => (error as { status?: number }).status === 409,
  );
  assert.equal(databaseRestoreCalls, 0);
  assert.equal(await fs.readFile(path.join(directory, "browser-data", profile.id, "sentinel"), "utf8"), "current");
  repository.close();
});

test("a backup larger than the extension archive limits restores, and rebuildable caches are left out", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const profile = await repository.createProfile({ name: "Heavy Env" });
  const profileDir = path.join(directory, "browser-data", profile.id, "Default");
  await fs.mkdir(path.join(profileDir, "Cache"), { recursive: true });
  await fs.writeFile(path.join(profileDir, "Cache", "data_0"), "cache");
  await fs.writeFile(path.join(profileDir, "History"), "history");
  await fs.truncate(path.join(profileDir, "History"), 150 * 1024 * 1024);
  const backupPath = path.join(directory, "heavy.cbpb");

  await service.exportToBackup({ outputPath: backupPath });
  await fs.writeFile(path.join(profileDir, "History"), "changed");
  await service.restoreFromBackup({ inputPath: backupPath });

  assert.equal((await fs.stat(path.join(profileDir, "History"))).size, 150 * 1024 * 1024);
  assert.equal(await fileExists(path.join(profileDir, "Cache")), false);
  assert.deepEqual(await fs.readdir(path.join(directory, "backup-work")), []);
  repository.close();
});

test("a failed restore puts every directory back and leaves no copy of the browser data behind", async () => {
  const scene = await makeRestoreScene();
  const restore = scene.repository.restoreFullBackupData.bind(scene.repository);
  let calls = 0;
  scene.repository.restoreFullBackupData = async (data) => {
    calls += 1;
    if (calls === 1) throw new Error("fixture commit failure");
    await restore(data);
  };

  await assert.rejects(scene.service.restoreFromBackup({ inputPath: scene.backupPath }), /fixture commit failure/);

  await scene.assertState("current");
  assert.deepEqual(await fs.readdir(path.join(scene.directory, "backup-work")), []);
  scene.repository.close();
});

test("a restore whose rollback fails names the preserved data, blocks data operations, and is recovered at the next start", async () => {
  const scene = await makeRestoreScene();
  const { restoreFullBackupData: restore, restoreSnapshot } = scene.repository;
  scene.repository.restoreFullBackupData = async (data) => {
    await restore.call(scene.repository, data);
    throw new Error("fixture failure after the commit");
  };
  scene.repository.restoreSnapshot = async () => {
    throw new Error("fixture database failure");
  };
  const coordinator = new DataMutationCoordinator();
  const service = makeService(scene.directory, scene.repository, new Set(), undefined, undefined, coordinator);

  await assert.rejects(service.restoreFromBackup({ inputPath: scene.backupPath }), (error: Error & { code?: string }) => {
    assert.equal(error.code, "APP_BACKUP_RECOVERY_REQUIRED");
    assert.ok(error.message.includes(path.join(scene.directory, "backup-work", "restore-")));
    return true;
  });
  assert.throws(() => coordinator.enter("environment-package"), { code: "ENVIRONMENT_DATA_OPERATION_IN_PROGRESS" });

  Object.assign(scene.repository, { restoreFullBackupData: restore, restoreSnapshot });
  const recovered = await makeService(scene.directory, scene.repository).recoverInterruptedRestore();
  await recovered.cleanup;
  assert.equal(recovered.outcome, "rolled-back");
  await scene.assertState("current");
  assert.deepEqual(await fs.readdir(path.join(scene.directory, "backup-work")), []);
  scene.repository.close();
});

test("a panel whose data directory was moved gets its previous state back when a restore fails", async () => {
  for (const committed of [false, true]) {
    const scene = await makeRestoreScene();
    await addRetainedExtension(scene.repository, scene.directory);
    scene.repository.close();
    const moved = `${scene.directory}-moved`;
    await fs.rename(scene.directory, moved);
    const repository = new SqlitePanelRepository({ dataDir: moved });
    const before = await repository.exportFullBackupData();
    const blocker = new DatabaseSync(path.join(moved, "cbpanel.sqlite"));
    if (committed) {
      const restore = repository.restoreFullBackupData.bind(repository);
      repository.restoreFullBackupData = async (data) => {
        await restore(data);
        throw new Error("fixture failure after the commit");
      };
    } else {
      // Refuses every write, so undoing a restore that never reached the database must not need one.
      blocker.exec("BEGIN IMMEDIATE");
    }

    await assert.rejects(
      makeService(moved, repository).restoreFromBackup({ inputPath: path.join(moved, "scene.cbpb") }),
      committed ? /fixture failure after the commit/ : /database is locked/,
    );
    blocker.close();

    assert.deepEqual(await repository.exportFullBackupData(), before);
    assert.equal(await fs.readFile(path.join(moved, "browser-data", scene.backupId, "Cookies"), "utf8"), "current");
    assert.deepEqual(await fs.readdir(path.join(moved, "backup-work")), []);
    repository.close();
  }
});

for (const phase of ["files-published", "rolling-back"] as const) {
  test(`a restore interrupted in ${phase} is settled after the data directory was moved`, async () => {
    const scene = await makeRestoreScene();
    await addRetainedExtension(scene.repository, scene.directory);
    const previous = await scene.repository.exportFullBackupData();
    const restored = {
      ...previous,
      profiles: previous.profiles.filter((profile) => profile.id === scene.backupId),
      environments: previous.environments.filter((environment) => environment.id === scene.backupId),
    };
    const transaction = await RestoreTransaction.begin(
      await createWorkDirectory(path.join(scene.directory, "backup-work"), "restore-"),
      {
        "browser-data": path.join(scene.directory, "browser-data"),
        extensions: path.join(scene.directory, "extensions"),
        "extension-artifacts": path.join(scene.directory, "extension-artifacts"),
        "extension-acquisition-journal": path.join(scene.directory, "extension-acquisition-journal"),
      },
      restored,
      (targetPath) => scene.repository.writeSnapshot(targetPath),
    );
    for (const name of ["browser-data", "extensions", "extension-artifacts"] as const) await transaction.publishDirectory(name);
    await transaction.enter("files-published");
    if (phase === "rolling-back") {
      await scene.repository.restoreFullBackupData(restored);
      await transaction.enter("rolling-back");
    }
    scene.repository.close();
    const moved = `${scene.directory}-moved`;
    await fs.rename(scene.directory, moved);

    const repository = new SqlitePanelRepository({ dataDir: moved });
    const recovery = await makeService(moved, repository).recoverInterruptedRestore();
    await recovery.cleanup;

    if (phase === "rolling-back") {
      assert.equal(recovery.outcome, "rolled-back");
      assert.deepEqual(await repository.exportFullBackupData(), previous);
      assert.equal(await fs.readFile(path.join(moved, "browser-data", scene.backupId, "Cookies"), "utf8"), "current");
    } else {
      assert.equal(recovery.outcome, "completed");
      assert.deepEqual((await repository.listEnvironments()).map((environment) => environment.id), [scene.backupId]);
      const extension = await repository.getExtension("retained-extension");
      assert.equal(extension?.localPath, path.join(moved, "extensions", "retained-extension"));
      assert.equal(extension?.artifactArchivePath, path.join(moved, "extension-artifacts", "retained-extension", "current.crx"));
      assert.equal(extension?.sourceUrl, extension?.artifactArchivePath);
    }
    assert.deepEqual(await fs.readdir(path.join(moved, "backup-work")), []);
    repository.close();
  });
}

test("a linked extension file that cannot be restored everywhere is left out of the backup with a warning", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const linked = await writeExtensionDirectory(path.join(directory, "development"), "linked");
  await fs.mkdir(path.join(linked, "lib"));
  await fs.writeFile(path.join(linked, "lib", "ok.js"), "ok");
  // Windows itself refuses to create the first and resolves the second to a trimmed name.
  const names = process.platform === "win32" ? [] : ["aux.js", "lib/trailing."];
  for (const name of names) await fs.writeFile(path.join(linked, name), "x");
  const extension = await repository.createExtension({
    name: "Linked",
    sourceKind: "local-directory",
    sourceUrl: linked,
    directoryMode: "reference",
    version: "1.0.0",
    manifestVersion: 3,
    installState: "installed",
    localPath: linked,
  });
  const backupPath = path.join(directory, "linked.cbpb");

  await repository.createProfile({ name: "Never Launched" });

  const exported = await service.exportToBackup({ outputPath: backupPath });

  // What is missing from the backup comes before what was never there, because the UI shows the first few.
  assert.equal(exported.warnings.length, names.length > 0 ? 2 : 1);
  assert.match(exported.warnings.at(-1)!, /Browser data not found for Never Launched/);
  for (const name of names) assert.ok(exported.warnings.some((warning) => warning.includes("Linked") && warning.includes(JSON.stringify(name))), name);
  await service.restoreFromBackup({ inputPath: backupPath });
  const restored = await repository.getExtension(extension.id);
  assert.equal(restored?.installState, "installed");
  assert.deepEqual((await fs.readdir(restored!.localPath!, { recursive: true })).sort(), ["lib", path.join("lib", "ok.js"), "manifest.json"]);

  // Browser data is the user's own: a file that a restore would refuse still fails the backup.
  if (names.length > 0) {
    const profile = await repository.createProfile({ name: "Hard Failure" });
    await fs.mkdir(path.join(directory, "browser-data", profile.id), { recursive: true });
    await fs.writeFile(path.join(directory, "browser-data", profile.id, "aux.js"), "x");
    await assert.rejects(service.exportToBackup({ outputPath: backupPath }), /cannot be restored on every platform/);
  }
  repository.close();
});

for (const interruptedAfter of ["journal", "one-directory", "all-directories", "database", "rollback-started"] as const) {
  test(`a restore interrupted after ${interruptedAfter} is settled at the next start`, async () => {
    const scene = await makeRestoreScene();
    const previous = await scene.repository.exportFullBackupData();
    const restored = {
      ...previous,
      profiles: previous.profiles.filter((profile) => profile.id === scene.backupId),
      environments: previous.environments.filter((environment) => environment.id === scene.backupId),
    };
    const workDir = await createWorkDirectory(path.join(scene.directory, "backup-work"), "restore-");
    const staged = path.join(RestoreTransaction.stagingDir(workDir), "browser-data", scene.backupId);
    await fs.mkdir(staged, { recursive: true });
    await fs.writeFile(path.join(staged, "Cookies"), "backup");
    const transaction = await RestoreTransaction.begin(workDir, {
      "browser-data": path.join(scene.directory, "browser-data"),
      extensions: path.join(scene.directory, "extensions"),
      "extension-artifacts": path.join(scene.directory, "extension-artifacts"),
      "extension-acquisition-journal": path.join(scene.directory, "extension-acquisition-journal"),
    }, restored, (targetPath) => scene.repository.writeSnapshot(targetPath));
    if (interruptedAfter !== "journal") await transaction.publishDirectory("browser-data");
    if (interruptedAfter !== "journal" && interruptedAfter !== "one-directory") {
      await transaction.publishDirectory("extensions");
      await transaction.publishDirectory("extension-artifacts");
      await transaction.enter("files-published");
    }
    if (interruptedAfter === "database" || interruptedAfter === "rollback-started") {
      await scene.repository.restoreFullBackupData(restored);
    }
    if (interruptedAfter === "rollback-started") await transaction.enter("rolling-back");
    scene.repository.close();

    const reopened = new SqlitePanelRepository({ dataDir: scene.directory });
    const service = makeService(scene.directory, reopened);
    const expected = interruptedAfter === "all-directories" || interruptedAfter === "database" ? "completed" : "rolled-back";
    const recovery = await service.recoverInterruptedRestore();
    await recovery.cleanup;

    assert.equal(recovery.outcome, expected);
    await scene.assertState(expected === "completed" ? "backup" : "current", reopened);
    assert.deepEqual(await fs.readdir(path.join(scene.directory, "backup-work")), []);
    assert.equal((await service.recoverInterruptedRestore()).outcome, undefined);
    reopened.close();
  });
}

test("startup removes copies left by interrupted runs but keeps old rollback snapshots", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const unfinished = path.join(directory, "backup-work", "restore-abc123");
  const legacyCopy = path.join(directory, "browser-data.restore-1700000000000-abc");
  const live = path.join(directory, "browser-data");
  const oldStaging = path.join(os.tmpdir(), "cbpanel-backup-restore-oldOld");
  const recentStaging = path.join(os.tmpdir(), "cbpanel-backup-restore-newNew");
  const snapshot = path.join(os.tmpdir(), "cbpanel-backup-rollback-keepMe");
  for (const item of [unfinished, legacyCopy, live, oldStaging, recentStaging, snapshot]) await fs.mkdir(item, { recursive: true });
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const item of [oldStaging, snapshot]) await fs.utimes(item, twoDaysAgo, twoDaysAgo);
  try {
    await (await makeService(directory, repository).recoverInterruptedRestore()).cleanup;

    for (const item of [unfinished, legacyCopy, oldStaging]) assert.equal(await fileExists(item), false, item);
    for (const item of [live, recentStaging, snapshot]) assert.equal(await fileExists(item), true, item);
  } finally {
    for (const item of [oldStaging, recentStaging, snapshot]) await fs.rm(item, { recursive: true, force: true });
    repository.close();
  }
});

// What the browser-data prune has to be able to see. publishFiles replaces `browser-data` while the
// rows still describe the old data, so a prune running in that window finds every restored directory
// unaccounted for and deletes it. The window opens before the first await, which is why the assertion sits
// immediately after startRestore returns — the restore itself is allowed to fail on the missing archive,
// because what is pinned is when the predicate answers yes and when it stops.
test("a restore is in flight from the moment it starts until it settles, which is what the prune guard reads", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);

  assert.equal(service.hasRestoreInFlight(), false);
  assert.equal(service.hasOperationInFlight(), false);
  const restore = service.startRestore({ inputPath: path.join(directory, "missing.cbpb") });
  assert.equal(service.hasRestoreInFlight(), true);
  assert.equal(service.hasOperationInFlight(), true);

  await settleOperation(service, restore.id);

  assert.equal(service.getOperation(restore.id)?.status, "failed");
  assert.equal(service.hasRestoreInFlight(), false);
  assert.equal(service.hasOperationInFlight(), false);

  // An export is not reported: it only reads, and only the directories registered environments name, which
  // a prune never treats as candidates. Blocking on it would refuse a cleanup for no reason.
  const exported = service.startExport({ outputPath: path.join(directory, "in-flight.cbpb") });
  assert.equal(service.hasRestoreInFlight(), false);
  assert.equal(service.hasOperationInFlight(), true);
  await settleOperation(service, exported.id);
  assert.equal(service.hasOperationInFlight(), false);

  repository.close();
});

async function writeExtensionDirectory(root: string, name: string): Promise<string> {
  const directory = path.join(root, "extensions", name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "manifest.json"),
    `${JSON.stringify({
      manifest_version: 3,
      name: "Backup Extension",
      version: "1.0.0",
      permissions: ["storage"],
    }, null, 2)}\n`,
    "utf8",
  );
  return directory;
}

function makeService(
  directory: string,
  repository: SqlitePanelRepository,
  activeIds = new Set<string>(),
  settingsChanged?: ConstructorParameters<typeof AppBackupService>[0]["settingsChanged"],
  verifyStoreCrxFileForTesting?: ReturnType<typeof createCrx3VerifierForTesting>["verifyFile"],
  mutationCoordinator?: DataMutationCoordinator,
): AppBackupService {
  return new AppBackupService({
    repository,
    browserDataDir: path.join(directory, "browser-data"),
    extensionCacheDir: path.join(directory, "extensions"),
    extensionRuntimeDir: path.join(directory, "extension-runtimes"),
    extensionArtifactDir: path.join(directory, "extension-artifacts"),
    activeEnvironmentIds: () => activeIds,
    settingsChanged,
    verifyStoreCrxFileForTesting,
    mutationCoordinator,
  });
}

/** A store extension as the panel records it: its paths are absolute and lie inside the data directory. */
async function addRetainedExtension(repository: SqlitePanelRepository, directory: string): Promise<void> {
  const storeId = "a".repeat(32);
  const listingUrl = `https://chromewebstore.google.com/detail/${storeId}`;
  const artifactPath = path.join(directory, "extension-artifacts", "retained-extension", "current.crx");
  await repository.createExtension({
    id: "retained-extension",
    name: "Retained",
    sourceKind: "local-crx",
    sourceUrl: artifactPath,
    artifactArchivePath: artifactPath,
    localPath: path.join(directory, "extensions", "retained-extension"),
    storeId,
    storeUrl: listingUrl,
    storeIdentity: { namespace: "chrome-web-store", storeId, listingUrl },
    provenance: {
      schemaVersion: 1,
      artifact: {
        providerId: "chrome-web-store",
        finalByteHost: "clients2.googleusercontent.com",
        fetchedAt: "2026-08-26T00:00:01.000Z",
        format: "crx3",
        size: 1,
        sha256: "1".repeat(64),
        retained: true,
      },
      verification: {
        level: "cws-publisher-verified",
        verifiedAt: "2026-08-26T00:00:02.000Z",
        proofDerivedStoreId: storeId,
        developerKeySha256: "2".repeat(64),
        publisherKeySha256: "3".repeat(64),
        publisherTrustRootId: "cbpanel-test-only-cws",
        publisherTrustRootVersion: 0,
        manifestSha256: "4".repeat(64),
        treeSha256: "5".repeat(64),
      },
    },
    updateProviderId: "chrome-web-store",
    updateState: { status: "idle" },
    version: "1.0.0",
    manifestVersion: 3,
    installState: "installed",
    updatePolicy: "auto",
    sha256: "1".repeat(64),
    manifestSha256: "4".repeat(64),
  });
}

/** A backup holding one environment, on a panel that has since changed it and gained another. */
async function makeRestoreScene() {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const service = makeService(directory, repository);
  const cookiesPath = (id: string) => path.join(directory, "browser-data", id, "Cookies");
  const writeCookies = async (id: string, value: string) => {
    await fs.mkdir(path.dirname(cookiesPath(id)), { recursive: true });
    await fs.writeFile(cookiesPath(id), value);
  };
  const { id: backupId } = await repository.createProfile({ name: "In Backup" });
  await writeCookies(backupId, "backup");
  const backupPath = path.join(directory, "scene.cbpb");
  await service.exportToBackup({ outputPath: backupPath });
  const { id: currentId } = await repository.createProfile({ name: "Only Current" });
  await writeCookies(backupId, "current");
  await writeCookies(currentId, "current");
  return {
    directory,
    repository,
    service,
    backupPath,
    backupId,
    async assertState(expected: "backup" | "current", source = repository): Promise<void> {
      const ids = (await source.listEnvironments()).map((environment) => environment.id).sort();
      assert.deepEqual(ids, expected === "backup" ? [backupId] : [backupId, currentId].sort());
      assert.equal(await fs.readFile(cookiesPath(backupId), "utf8"), expected);
      assert.equal(await fileExists(cookiesPath(currentId)), expected === "current");
    },
  };
}

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-backup-"));
}

/** startExport / startRestore hand back a queued operation and run it detached, so waiting is the test's job. */
async function settleOperation(service: AppBackupService, id: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const status = service.getOperation(id)?.status;
    if (status === "succeeded" || status === "failed") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`App backup operation ${id} did not settle.`);
}

async function fileExists(inputPath: string): Promise<boolean> {
  try {
    await fs.access(inputPath);
    return true;
  } catch {
    return false;
  }
}
