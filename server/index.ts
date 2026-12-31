import express from "express";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BrowserProfile,
  type PanelState,
  type ProfilePreflightXrayEngine,
  type ProxySettings,
  buildProxyUrl,
  defaultProfile,
  localizedText,
  maskProfileSecrets,
  normalizeProfile,
  normalizeProxySettings,
  proxyUsesXray,
} from "../src/shared/profile";
import { xrayInsecureIgnored, xrayUnsupportedMessage, xrayUnsupportedReason } from "../src/shared/xray";
import type {
  BrowserEnvironment,
  NetworkCheckResult,
  ProxyBatchCheckResult,
  ProxyBatchDeleteResult,
  ProxyEntity,
  ProxySubscriptionEntity,
  SystemDiagnostics,
} from "../src/shared/entities";
import { assertProxyNotRemoved } from "../src/shared/proxyRemoval";
import { type AppSettings, resolveNetworkTraceProvider } from "../src/shared/settings";
import {
  payloadTooLargeMessage,
  readBindEnvironmentIds,
  readApprovedAddedPermissions,
  readDirectoryMode,
  readExtensionPreferencePatch,
  readImportConflictHeaders,
  readImportConflictOptions,
  readUnbindEnvironmentIds,
  readUploadedArchive,
} from "./lib/extensionRequest";
import { watchParentLifetime } from "./lib/parentLifetime";
import { createApiRequestGuard, parseAllowedHosts } from "./lib/requestGuard";
import { launchProfileFromRequest, stopProfileFromRequest } from "./lib/sessionRequest";
import { StartupError, listenError } from "./lib/startupError";
import { createExtensionAcquisitionRouter } from "./routes/extensionAcquisitionRoutes";
import { BinaryService, PACKAGE_VERSIONS } from "./services/binaryService";
import { AppUpdateService } from "./services/appUpdateService";
import { PrivateCoreSecretStore } from "./services/privateCoreSecretStore";
import { AppBackupService } from "./services/appBackupService";
import { DesktopRuntimeService } from "./services/desktopRuntimeService";
import { acquireDataDirectoryLock, type DataDirectoryLock } from "./services/dataDirectoryLock";
import { DataMutationCoordinator } from "./services/dataMutationCoordinator";
import { ExtensionService } from "./services/extensionService";
import { ExtensionProfileDataService } from "./services/extensionProfileDataService";
import { EnvironmentDataService } from "./services/environmentDataService";
import { EnvironmentPackageService } from "./services/environmentPackageService";
import { readHostDiagnostics } from "./services/hostDiagnostics";
import { ExtensionAcquisitionService } from "./services/extensionAcquisitionService";
import { ExtensionAcquisitionSessionService } from "./services/extensionAcquisitionSessionService";
import { createExtensionProviderRegistry } from "./services/extensionProviders/providerRegistry";
import { GithubMirrorProbeService } from "./services/githubMirrorProbeService";
import { GeoipDatabaseService } from "./services/geoipDatabaseService";
import { readLaunchGeoFromDb } from "./services/launchGeoipService";
import { assertPackagedHumanizeBrowser, assertPackagedHumanizeSource, installPackagedInspectorShim } from "./services/packagedRuntime";
import { ProxyService } from "./services/proxyService";
import { ProxyCheckPool } from "./services/proxyCheckPool";
import { ProxySubscriptionService } from "./services/proxySubscriptionService";
import { ProviderHttpClient } from "./services/providerHttpClient";
import {
  browserEvaluateCallbackSerializationHealth,
  SessionService,
  type SessionXrayBridge,
} from "./services/sessionService";
import { XrayService } from "./services/xrayService";
import { SqlitePanelRepository } from "./storage/sqliteStore";

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(__filename), "..");
const DATA_DIR = process.env.CBPANEL_DATA_DIR
  ? path.resolve(process.env.CBPANEL_DATA_DIR)
  : path.join(ROOT_DIR, "data");
const BROWSER_DATA_DIR = path.join(DATA_DIR, "browser-data");
const EXTENSION_RUNTIME_DIR = path.join(DATA_DIR, "extension-runtimes");
const EXTENSION_ARTIFACT_DIR = path.join(DATA_DIR, "extension-artifacts");
const EXTENSION_ACQUISITION_DIR = path.join(DATA_DIR, "extension-acquisitions");
const PORT = Number(process.env.PORT ?? 4173);
const HOST = "127.0.0.1";
const SHELL_MODE = process.env.CBPANEL_SHELL === "desktop" ? "desktop" : "web";
const DESKTOP_TOKEN = process.env.CBPANEL_DESKTOP_TOKEN;
const API_ONLY = process.env.CBPANEL_API_ONLY === "1";
const PORTABLE = Boolean(process.env.CBPANEL_PORTABLE);
const ALLOWED_HOSTS = process.env.CBPANEL_ALLOWED_HOSTS;
// Set by the desktop shell, whose stdin pipe tells the sidecar that the shell is gone.
const EXIT_WITH_STDIN = process.env.CBPANEL_EXIT_WITH_STDIN === "1";
// A restarted shell may meet the previous sidecar while it is still closing browsers.
const DATA_DIR_LOCK_WAIT_MS = SHELL_MODE === "desktop" ? 15_000 : 3_000;
const DESKTOP_CORS_HEADERS = "authorization,content-type,x-cbpanel-token,x-cbpanel-conflict-disposition,x-cbpanel-conflict-extension-id";
const DESKTOP_CORS_METHODS = "GET,POST,PUT,DELETE,OPTIONS";
const PACKAGED_RUNTIME = Boolean((process as NodeJS.Process & { pkg?: unknown }).pkg);
const RELEASE_SMOKE = process.env.CBPANEL_RELEASE_SMOKE === "1";
// A restore that is cut off is recovered at the next start, so this only has to cover an ordinary one.
const SHUTDOWN_DATA_OPERATION_WAIT_SECONDS = 600;
const EXTENSION_UPLOAD_LIMIT = "200mb";

// Must run before anything loads cloakbrowser or playwright-core: the packaged Node has no inspector.
installPackagedInspectorShim();

const repository = new SqlitePanelRepository({
  dataDir: DATA_DIR,
  portable: PORTABLE,
});
const dataMutationCoordinator = new DataMutationCoordinator();
const privateCoreSecrets = new PrivateCoreSecretStore({ dataDir: DATA_DIR, desktop: SHELL_MODE === "desktop" });

const binaryService = new BinaryService({
  dataDir: DATA_DIR,
  portable: PORTABLE,
  readSettings: () => repository.getSettings(),
  saveSettings: (patch) => repository.saveSettings(patch),
  // Read lazily: sessionService is constructed below, and the prune needs the answer at call time.
  hasActiveSessions: () => activeEnvironmentIds().size > 0,
  readPrivateToken: () => privateCoreSecrets.read(),
  savePrivateToken: (token) => privateCoreSecrets.write(token),
  // Lazy as well: the probe service is constructed below.
  resolveMirrorPrefix: async () => {
    const settings = await repository.getSettings();
    return (await githubMirrorProbeService.resolvePrefix(settings))?.prefix;
  },
  // Also lazy, for the same reason: proxyService is constructed below. Injected rather than imported so
  // BinaryService owns only the GeoLite2 cache path and ProxyService owns only the exit probe.
  resolveLaunchGeo: async (proxyUrl) => {
    const result = await proxyService.resolveLaunchGeo({ enabled: true, raw: proxyUrl }, {
      traceSettings: (await repository.getSettings()).networkTrace,
      geoipDbPath: await binaryService.resolveGeoipDbPath(),
    });
    return {
      exitIp: result.ip,
      timezone: result.geo?.timezone,
      locale: result.geo?.locale,
    };
  },
});

// One definition for every service that rm's or renames a file a browser may have open: the browser
// core's cache, the extension directories, the environment packages. It lives on SessionService because
// only that knows about a stop whose close was never confirmed — a session that is no longer launchable
// but whose process may still be alive. Read lazily: sessionService is constructed below.
function activeEnvironmentIds(): Set<string> {
  return sessionService.profileIdsHoldingRuntime();
}

function activeDataOperation(): string | undefined {
  switch (dataMutationCoordinator.activeReason()) {
    case "app-backup": return "执行应用备份或恢复";
    case "environment-package": return "导入或导出环境包";
    case "extension-cache-commit": return "提交扩展缓存";
    default: break;
  }
  switch (dataMutationCoordinator.closedReason()) {
    case "shutdown": return "随 CBPanel 一起关闭";
    case "recovery": return "等待 CBPanel 重启后恢复";
    default: return undefined;
  }
}

function assertNoDataOperationInFlight(): void {
  const operation = activeDataOperation();
  if (!operation) return;
  throw Object.assign(new Error(`环境数据正在${operation}，请等它完成后再开始其他数据操作。`), {
    status: 409,
    code: "ENVIRONMENT_DATA_OPERATION_IN_PROGRESS",
  });
}

/**
 * After a restore whose rollback failed, the next start puts the previous database and directories back. Until
 * then a saved change would be lost with it, and a cleanup would compare rows with directories that do not
 * belong together and delete the previous data.
 */
function refuseChangesUntilRecovered(request: express.Request, response: express.Response, next: express.NextFunction): void {
  const readsOnly = request.method === "GET" || request.method === "HEAD";
  if (dataMutationCoordinator.closedReason() !== "recovery" || readsOnly || request.path === "/desktop/shutdown") {
    next();
    return;
  }
  try {
    assertNoDataOperationInFlight();
    next();
  } catch (error) {
    sendError(response, error);
  }
}

async function withEnvironmentRelationMutation<T>(operation: () => Promise<T>): Promise<T> {
  const lease = dataMutationCoordinator.enter("extension-cache-commit");
  try {
    return await lease.runWithExtensions(["extension-bindings"], operation);
  } finally {
    lease.release();
  }
}

const extensionProviderHttpClient = new ProviderHttpClient();
const extensionProviderRegistry = createExtensionProviderRegistry({
  chromeWebStore: {
    httpClient: extensionProviderHttpClient,
    readBrowserCoreVersion: async () => {
      const info = await binaryService.readInfo();
      return info.installed && typeof info.version === "string" ? info.version : undefined;
    },
  },
  crxsoso: {
    httpClient: extensionProviderHttpClient,
  },
});

const extensionProfileDataService = new ExtensionProfileDataService({ browserDataDir: BROWSER_DATA_DIR });
const extensionService = new ExtensionService({
  repository,
  extensionCacheDir: path.join(DATA_DIR, "extensions"),
  extensionArchiveDir: path.join(DATA_DIR, "extension-archives"),
  extensionRuntimeDir: EXTENSION_RUNTIME_DIR,
  extensionArtifactDir: EXTENSION_ARTIFACT_DIR,
  extensionAcquisitionDir: EXTENSION_ACQUISITION_DIR,
  mutationCoordinator: dataMutationCoordinator,
  readSettings: () => repository.getSettings(),
  probeArtifactProvider: (providerId, storeId, destinationPath, signal) => (
    extensionProviderRegistry.artifact(providerId).resolveCurrent({ storeId, destinationPath }, signal)
  ),
  browserDataDir: BROWSER_DATA_DIR,
  activeEnvironmentIds,
  // Chrome deletes an extension's profile data when it is uninstalled; this panel loads unpacked
  // copies and removes them itself, so the equivalent cleanup is wired in explicitly.
  profileData: extensionProfileDataService,
});
const extensionAcquisitionService = new ExtensionAcquisitionService({
  readSettings: () => repository.getSettings(),
  providerRegistry: extensionProviderRegistry,
});
const extensionAcquisitionSessionService = new ExtensionAcquisitionSessionService({
  acquisitionRoot: EXTENSION_ACQUISITION_DIR,
  repository,
  providerRegistry: extensionProviderRegistry,
  readSettings: () => repository.getSettings(),
  resolveCatalogObservation: (observationId, storeId) => (
    extensionAcquisitionService.catalogObservation(observationId, storeId)
  ),
  commitPrepared: (acquisition, request) => (
    extensionService.commitPreparedAcquisition(acquisition, request)
  ),
  retainedSessionIds: () => extensionService.pendingCommitSessionIds(),
  recordUpdateObservation: (targetExtensionId, providerId, observation, expectedUpdatedAt) => (
    extensionService.recordRemoteUpdateObservation(targetExtensionId, providerId, observation, expectedUpdatedAt)
  ),
});
const sessionService = new SessionService({
  browserDataDir: BROWSER_DATA_DIR,
  readBinaryInfo: () => binaryService.readLaunchInfo(),
  extensionService,
  readEnvironment: (id) => repository.getEnvironment(id),
  checkNetwork: (profile) => checkProfileNetwork(profile),
  readSettings: () => repository.getSettings(),
  // Read at call time, not captured: an operation can start after a launch has begun.
  activeCacheOperation: () => binaryService.activeCacheOperation(),
  activeDataOperation,
  // The same GeoLite2 file the wrapper reads at launch, so a first-use ~70MB fetch happens before a
  // browser process exists instead of inside the formal-launch budget.
  geoipDatabase: {
    ensure: (options) => geoipDatabaseService.ensure(options),
    isPresent: () => geoipDatabaseService.isPresent(),
    lookup: async (ip) => readLaunchGeoFromDb(await binaryService.resolveGeoipDbPath(), ip),
  },
  // Resolved through closures: xrayService is constructed below, and every call comes from a launch.
  xray: {
    isRequired: (profile) => proxyGoesThroughEngine(profile.proxy),
    start: (profile, ownerId, onEvent, signal) => startSessionXray(profile, ownerId, onEvent, signal),
    preflight: (profile) => preflightSessionXray(profile),
  } satisfies SessionXrayBridge,
});
const proxyService = new ProxyService();
const proxyCheckPool = new ProxyCheckPool();
const proxySubscriptionService = new ProxySubscriptionService({
  repository,
  // Through a closure: xrayService is constructed below.
  engineInstalled: async () => (await xrayService.resolveBinary()).source !== "missing",
});
const environmentDataService = new EnvironmentDataService({
  browserDataDir: BROWSER_DATA_DIR,
  extensionRuntimeDir: EXTENSION_RUNTIME_DIR,
  // Through a closure for the same reason.
  removeEngineData: (id) => xrayService.removeInstanceData(id),
});
const environmentPackageService = new EnvironmentPackageService({
  repository,
  browserDataDir: BROWSER_DATA_DIR,
  extensionCacheDir: path.join(DATA_DIR, "extensions"),
  extensionArtifactDir: EXTENSION_ARTIFACT_DIR,
  activeEnvironmentIds,
  mutationCoordinator: dataMutationCoordinator,
});
const appBackupService = new AppBackupService({
  repository,
  browserDataDir: BROWSER_DATA_DIR,
  extensionCacheDir: path.join(DATA_DIR, "extensions"),
  extensionArtifactDir: EXTENSION_ARTIFACT_DIR,
  extensionRuntimeDir: EXTENSION_RUNTIME_DIR,
  activeEnvironmentIds,
  runSettingsMutation: (run) => binaryService.runExternalSettingsMutation(run),
  settingsChanged: (settings) => {
    extensionAcquisitionService.settingsChanged(settings);
    extensionAcquisitionSessionService.settingsChanged(settings);
    extensionService.settingsChanged(settings);
  },
  mutationCoordinator: dataMutationCoordinator,
});
const githubMirrorProbeService = new GithubMirrorProbeService();
// The GeoLite2 cache lives under the managed browser-core root; the path is resolved lazily because
// that root depends on managed env applied by BinaryService on its first read.
const geoipDatabaseService = new GeoipDatabaseService({
  databasePath: () => binaryService.resolveGeoipDbPath(),
});
const xrayService = new XrayService({
  dataDir: DATA_DIR,
  readSettings: () => repository.getSettings(),
  saveSettings: (patch) => binaryService.saveSettingsPatch(patch),
  // GeoIP and Xray share mirror settings; neither needs an installed CloakBrowser core.
  resolveMirrorPrefix: async () => {
    const settings = await repository.getSettings();
    return (await githubMirrorProbeService.resolvePrefix(settings))?.prefix;
  },
});
const desktopRuntimeService = new DesktopRuntimeService({
  shellMode: SHELL_MODE,
  host: HOST,
  port: PORT,
  portable: PORTABLE,
  versions: { wrapper: PACKAGE_VERSIONS.cloakbrowser, app: PACKAGE_VERSIONS.cbpanel },
});
const appUpdateService = new AppUpdateService({
  currentVersion: PACKAGE_VERSIONS.cbpanel ?? "0.0.0",
  manifestUrl: process.env.CBPANEL_APP_UPDATE_MANIFEST_URL,
  readSettings: () => repository.getSettings(),
  saveSettings: (patch) => repository.saveSettings(patch),
  portable: PORTABLE,
  // Resolved per check: "auto-best" must use the probe's measured winner, not a constant.
  resolveMirrorPrefix: async () => {
    const settings = await repository.getSettings();
    return (await githubMirrorProbeService.resolvePrefix(settings))?.prefix;
  },
});

function isRuntimeDataPath(inputPath: string): boolean {
  const absolutePath = path.isAbsolute(inputPath) ? inputPath : path.join(ROOT_DIR, inputPath);
  const normalizedPath = path.normalize(absolutePath);
  const normalizedDataDir = path.normalize(DATA_DIR);
  const comparablePath = process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
  const comparableDataDir = process.platform === "win32" ? normalizedDataDir.toLowerCase() : normalizedDataDir;
  return comparablePath === comparableDataDir || comparablePath.startsWith(`${comparableDataDir}${path.sep}`);
}

async function panelState(): Promise<PanelState> {
  const [
    profiles,
    environments,
    groups,
    tags,
    proxies,
    extensions,
    trash,
    settings,
    storage,
    proxySubscriptions,
  ] = await Promise.all([
    repository.listProfiles(),
    repository.listEnvironments(),
    repository.listGroups(),
    repository.listTags(),
    repository.listProxies(),
    repository.listExtensions(),
    repository.listTrashEnvironments(),
    repository.getSettings(),
    repository.getInfo(),
    repository.listProxySubscriptions(),
  ]);
  return {
    profiles,
    environments,
    groups,
    tags,
    proxies,
    proxySubscriptions,
    extensions,
    trash,
    sessions: sessionService.listSessions(),
    meta: {
      dataDir: DATA_DIR,
      profileCount: profiles.length,
    },
    settings,
    storage,
  };
}

// A stored proxy with its credentials, or a 404. One lookup for every route that needs the real values.
async function findProxyWithSecrets(proxyId: string): Promise<ProxyEntity> {
  const proxy = (await repository.listProxies({ includeSecrets: true })).find((item) => item.id === proxyId);
  if (!proxy) throw Object.assign(new Error("代理不存在"), { status: 404 });
  return proxy;
}

// A stored proxy as the profile-shaped patch the proxy service takes. `raw` is cleared on purpose: the
// entity carries discrete parts, and a stale raw URL would win over them in buildProxyUrl.
function proxySettingsFrom(proxy: ProxyEntity): ProxySettings {
  return {
    enabled: true,
    raw: "",
    scheme: proxy.scheme,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username,
    password: proxy.password,
    bypass: proxy.bypass,
    shareLink: proxy.shareLink,
    preProxyId: proxy.preProxyId,
    ipStrategy: proxy.ipStrategy,
    utlsFingerprint: proxy.utlsFingerprint,
  };
}

/**
 * The front proxy a chained proxy names, with its credentials. One level only: a front proxy that is
 * itself chained is refused, because dialling it directly would skip its own front proxy.
 */
async function resolveXrayPreProxy(proxy: ProxySettings): Promise<ProxySettings | undefined> {
  const preProxyId = proxy.preProxyId.trim();
  if (!preProxyId) return undefined;
  const entity = (await repository.listProxies({ includeSecrets: true })).find((item) => item.id === preProxyId);
  if (!entity) {
    throw Object.assign(new Error("前置代理已不存在（可能已被删除或被订阅移除）；请在代理设置中重新选择前置代理，或选择“不使用前置代理”。"), {
      status: 400,
      code: "XRAY_PRE_PROXY_MISSING",
    });
  }
  if (entity.status === "disabled") {
    throw Object.assign(new Error(`前置代理“${entity.name}”已停用；请启用它或改用其他前置代理。`), {
      status: 409,
      code: "XRAY_PRE_PROXY_DISABLED",
    });
  }
  if (entity.preProxyId.trim()) {
    throw Object.assign(new Error(`前置代理“${entity.name}”自身也设置了前置代理，不支持多级代理链；请改用没有前置代理的代理，或清除它的前置代理。`), {
      status: 409,
      code: "XRAY_PRE_PROXY_CHAINED",
      params: { proxy: entity.name },
    });
  }
  return proxySettingsFrom(entity);
}

async function startSessionXray(
  profile: BrowserProfile,
  ownerId: string,
  onEvent: Parameters<SessionXrayBridge["start"]>[2],
  signal: AbortSignal,
) {
  const preProxy = await resolveXrayPreProxy(profile.proxy);
  return xrayService.start({ ownerId, proxy: profile.proxy, preProxy, onEvent, signal });
}

async function preflightSessionXray(profile: BrowserProfile): Promise<ProfilePreflightXrayEngine> {
  const status = await xrayService.readStatus();
  let preProxy: ProfilePreflightXrayEngine["preProxy"];
  const preProxyId = profile.proxy.preProxyId.trim();
  if (preProxyId) {
    try {
      const resolved = await resolveXrayPreProxy(profile.proxy);
      const entity = (await repository.listProxies()).find((item) => item.id === preProxyId);
      const unsupported = resolved && xrayUnsupportedReason(resolved);
      preProxy = unsupported
        ? { id: preProxyId, name: entity?.name, ok: false, detail: xrayUnsupportedMessage(unsupported) }
        : { id: preProxyId, name: entity?.name, ok: true, ...(resolved && xrayInsecureIgnored(resolved) ? { insecureIgnored: true } : {}) };
    } catch (error) {
      const { code, params, message } = error as Error & { code?: string; params?: Record<string, string> };
      preProxy = {
        id: preProxyId,
        ok: false,
        detail: code === "XRAY_PRE_PROXY_CHAINED" ? localizedText("error.preProxyChained", params) : message,
      };
    }
  }
  return {
    installed: status.installed,
    binaryPath: status.binaryPath,
    version: status.version,
    preProxy,
  };
}

/**
 * The routing decision every launch and check shares: nodes and chains need the engine, plain
 * proxies follow `xray.nativeProxyRouting` — through the engine when it is installed (auto), always,
 * or never. Read at call time so an install or a settings change applies to the next launch.
 */
async function proxyGoesThroughEngine(proxy: ProxySettings): Promise<boolean> {
  if (!proxy.enabled) return false;
  const settings = await repository.getSettings();
  const routing = settings.xray.nativeProxyRouting;
  const engineInstalled = routing === "auto" ? (await xrayService.resolveBinary()).source !== "missing" : false;
  return proxyUsesXray(proxy, { nativeProxyRouting: routing, engineInstalled });
}

/**
 * Runs a proxy check through whatever the proxy needs: directly for a plain http/socks proxy that the
 * routing setting leaves alone, and through a short-lived Xray engine otherwise, so the check answers
 * for the exact path a launch would take.
 */
async function withProxyThroughEngine<T>(
  proxy: ProxySettings,
  run: (effectiveProxy: Partial<ProxySettings>) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  assertProxyNotRemoved(proxy);
  if (!await proxyGoesThroughEngine(proxy)) return run(proxy);
  const preProxy = await resolveXrayPreProxy(proxy);
  return xrayService.withTemporaryProxy(
    { proxy, preProxy, signal },
    (localProxyUrl) => run({ enabled: true, raw: localProxyUrl, bypass: proxy.bypass }),
  );
}

function proxySettingsFromRequest(body: unknown): ProxySettings {
  const patch = body && typeof body === "object" ? (body as Partial<ProxySettings>) : {};
  return normalizeProxySettings({ ...defaultProfile().proxy, ...patch });
}

// `proxyUrl` mirrors `cloakbrowser info --proxy <url>`: given one, the diagnostics also report the exit
// IP, timezone and locale a `geoip: true` launch through that proxy would apply. Without one nothing is
// resolved and no network call is made, which is how upstream leaves plain `info`.
async function systemDiagnostics(proxyUrl?: string): Promise<SystemDiagnostics> {
  const [storage, extensions, settings, browserCoreDiagnostics, xrayEngine, host] = await Promise.all([
    repository.getInfo(),
    repository.listExtensions(),
    repository.getSettings(),
    binaryService.readWrapperDiagnostics({ quick: true, proxy: proxyUrl }),
    xrayService.readStatus(),
    readHostDiagnostics(),
  ]);
  const traceProvider = resolveNetworkTraceProvider(settings.networkTrace);
  const sessions = sessionService.listSessions();
  // Every subsystem that records a failure contributes, so the row named "recent errors" actually covers
  // the machine rather than one of its parts. Sorted newest-first below and capped, because this is an
  // at-a-glance list; the full exports carry everything.
  const recentErrors: SystemDiagnostics["recentErrors"] = [
    ...extensions
      .filter((extension) => extension.lastError)
      .map((extension) => ({
        at: extension.lastCheckedAt ?? extension.updatedAt,
        source: `extension:${extension.name}`,
        message: extension.lastError ?? "",
      })),
    ...sessions
      .filter((session) => session.lastError)
      .map((session) => ({
        at: session.stoppedAt ?? session.startedAt ?? new Date().toISOString(),
        source: `session:${session.profileId}`,
        message: session.lastError ?? "",
      })),
    ...(xrayEngine.lastError
      ? [{ at: new Date().toISOString(), source: "xray", message: xrayEngine.lastError }]
      : []),
    ...(browserCoreDiagnostics.error
      ? [{ at: browserCoreDiagnostics.checkedAt, source: "browser-core", message: browserCoreDiagnostics.error }]
      : []),
  ];
  return {
    checkedAt: new Date().toISOString(),
    schemaVersion: 5,
    dataDir: DATA_DIR,
    databasePath: storage.databasePath,
    portable: storage.portable,
    host,
    sessions: {
      total: sessions.length,
      running: sessions.filter((session) => session.status === "running").length,
      launching: sessions.filter((session) => session.status === "launching").length,
      stopping: sessions.filter((session) => session.status === "stopping").length,
      error: sessions.filter((session) => session.status === "error").length,
      unconfirmed: sessions.filter((session) => session.closeUnconfirmed).length,
    },
    networkTrace: {
      providerId: traceProvider.id,
      providerName: traceProvider.name,
      providerUrl: traceProvider.url,
      timeoutSeconds: settings.networkTrace.timeoutSeconds,
    },
    extensionCache: {
      directory: path.join(DATA_DIR, "extensions"),
      installedCount: extensions.filter((extension) => extension.installState === "installed").length,
    },
    browserCoreDiagnostics,
    xrayEngine,
    recentErrors: recentErrors
      .sort((left, right) => right.at.localeCompare(left.at))
      .slice(0, 20),
  };
}

async function checkProfileNetwork(profile: BrowserProfile): Promise<NetworkCheckResult> {
  const environment = await repository.getEnvironment(profile.id);
  const settings = await repository.getSettings();
  const result = await withProxyThroughEngine(profile.proxy, (effectiveProxy) => proxyService.check(effectiveProxy, {
    source: "environment-check",
    traceSettings: settings.networkTrace,
  }))
    .catch((error) => networkCheckFailure(error));
  await repository.saveEnvironmentNetworkCheck(profile.id, result);
  if (environment?.proxyId) await repository.saveProxyCheckResult(environment.proxyId, result);
  return result;
}

type ReleaseSmokeDependencyHealth = {
  packaged: boolean;
  dependencies: Array<{
    name: string;
    ok: boolean;
    version?: string;
    error?: string;
  }>;
};

async function releaseSmokeDependencyHealth(): Promise<ReleaseSmokeDependencyHealth> {
  const dependencies = await Promise.all([
    inspectReleaseSmokeDependency("playwright-core", () => import("playwright-core")),
    inspectReleaseSmokeDependency("socks-proxy-agent", () => import("socks-proxy-agent")),
    inspectReleaseSmokeDependency("undici", () => import("undici")),
    inspectReleaseSmokeDependency("humanize-playwright-source", assertPackagedHumanizeSource),
  ]);
  if (process.env.CBPANEL_RELEASE_SMOKE_HUMANIZE === "1") {
    dependencies.push(await inspectReleaseSmokeDependency("humanize-browser", assertPackagedHumanizeBrowser));
  }
  const callbackHealth = browserEvaluateCallbackSerializationHealth();
  const failedCallbacks = callbackHealth.filter((callback) => !callback.ok);
  dependencies.push({
    name: "browser-evaluate-serialization",
    ok: failedCallbacks.length === 0,
    ...(failedCallbacks.length > 0
      ? {
          error: failedCallbacks
            .map((callback) => `${callback.name}: ${callback.error ?? "unknown serialization failure"}`)
            .join("; "),
        }
      : {}),
  });
  return {
    packaged: PACKAGED_RUNTIME,
    dependencies,
  };
}

async function inspectReleaseSmokeDependency(
  name: string,
  loader: () => Promise<unknown>,
): Promise<ReleaseSmokeDependencyHealth["dependencies"][number]> {
  try {
    const module = await loader();
    return {
      name,
      ok: true,
      version: readModuleVersion(module),
    };
  } catch (error) {
    return {
      name,
      ok: false,
      error: (error as Error).message,
    };
  }
}

function readModuleVersion(module: unknown): string | undefined {
  if (!module || typeof module !== "object") return undefined;
  const record = module as Record<string, unknown>;
  const version = record.version ?? (record.default && typeof record.default === "object" ? (record.default as Record<string, unknown>).version : undefined);
  return typeof version === "string" ? version : undefined;
}

function networkCheckFailure(error: unknown): NetworkCheckResult {
  return {
    checkedAt: new Date().toISOString(),
    ok: false,
    source: "environment-check",
    error: (error as Error).message,
  };
}

const PROXY_BATCH_LIMIT = 500;

function proxySubscriptionInputFrom(body: unknown): Partial<ProxySubscriptionEntity> {
  const record = typeof body === "object" && body ? (body as Record<string, unknown>) : {};
  const input: Partial<ProxySubscriptionEntity> = {};
  if (typeof record.name === "string") input.name = record.name;
  if (typeof record.url === "string") input.url = record.url;
  if (typeof record.notes === "string") input.notes = record.notes;
  if (typeof record.autoRefresh === "boolean") input.autoRefresh = record.autoRefresh;
  if (typeof record.refreshIntervalHours === "number") input.refreshIntervalHours = record.refreshIntervalHours;
  if (typeof record.excludeKeywords === "string") input.excludeKeywords = record.excludeKeywords;
  if (record.status === "enabled" || record.status === "disabled") input.status = record.status;
  return input;
}

function readProxyIdList(value: unknown): string[] {
  if (!Array.isArray(value)) throw Object.assign(new Error("ids 必须是代理 id 数组"), { status: 400, code: "PROXY_IDS_INVALID" });
  const ids = [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))];
  if (ids.length === 0) throw Object.assign(new Error("ids 不能为空"), { status: 400, code: "PROXY_IDS_INVALID" });
  if (ids.length > PROXY_BATCH_LIMIT) throw Object.assign(new Error(`一次最多处理 ${PROXY_BATCH_LIMIT} 个代理`), { status: 400, code: "PROXY_IDS_INVALID" });
  return ids;
}

async function checkProxyById(id: string, traceSettings: AppSettings["networkTrace"], signal: AbortSignal): Promise<ProxyBatchCheckResult> {
  const checkedAt = new Date().toISOString();
  try {
    const proxy = await findProxyWithSecrets(id);
    const result = await withProxyThroughEngine(proxySettingsFrom(proxy), (effectiveProxy) => proxyService.check(effectiveProxy, {
      traceSettings,
      source: "proxy-check",
      signal,
    }), signal).catch((error): NetworkCheckResult => ({ checkedAt, ok: false, source: "proxy-check", error: (error as Error).message }));
    // An interrupted probe says nothing about this node. Preserve its previous result.
    signal.throwIfAborted();
    await repository.saveProxyCheckResult(id, result);
    return { id, result };
  } catch (error) {
    signal.throwIfAborted();
    return { id, result: { checkedAt, ok: false, source: "proxy-check", error: (error as Error).message } };
  }
}

/**
 * True when the caller asked for a streamed batch. The JSON body stays the default so the API is
 * unchanged for scripted callers; the panel opts in per request.
 */
function wantsNdjson(request: express.Request): boolean {
  const accept = request.header("accept") ?? "";
  return accept.split(",").some((entry) => entry.split(";")[0]!.trim().toLowerCase() === "application/x-ndjson");
}

function requireDesktopToken(request: express.Request, response: express.Response, next: express.NextFunction): void {
  if (SHELL_MODE !== "desktop") {
    next();
    return;
  }

  if (!DESKTOP_TOKEN) {
    response.status(503).json({ error: "Desktop sidecar token is not configured" });
    return;
  }

  if (hasDesktopShellToken(request)) {
    next();
    return;
  }

  void allowAdvancedWebEntryApi(request)
    .then((allowed) => {
      if (allowed) {
        next();
        return;
      }
      response.status(401).json({ error: "Desktop API token is invalid" });
    })
    .catch((error) => sendError(response, error));
}

function requireDesktopShellToken(request: express.Request, response: express.Response, next: express.NextFunction): void {
  if (SHELL_MODE !== "desktop") {
    response.status(404).json({ error: "Desktop shutdown is not available in web mode" });
    return;
  }

  if (!DESKTOP_TOKEN) {
    response.status(503).json({ error: "Desktop sidecar token is not configured" });
    return;
  }

  if (!hasDesktopShellToken(request)) {
    response.status(401).json({ error: "Desktop API token is invalid" });
    return;
  }

  next();
}

function hasDesktopShellToken(request: express.Request): boolean {
  if (!DESKTOP_TOKEN) return false;
  const authorization = request.header("authorization");
  const headerToken = request.header("x-cbpanel-token");
  const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
  return headerToken === DESKTOP_TOKEN || bearerToken === DESKTOP_TOKEN;
}

function desktopSidecarCors(request: express.Request, response: express.Response, next: express.NextFunction): void {
  if (SHELL_MODE !== "desktop") {
    next();
    return;
  }

  const origin = request.header("origin");
  if (origin && isAllowedDesktopOrigin(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Headers", DESKTOP_CORS_HEADERS);
  response.setHeader("Access-Control-Allow-Methods", DESKTOP_CORS_METHODS);

  if (request.method === "OPTIONS") {
    response.sendStatus(204);
    return;
  }

  next();
}

function isAllowedDesktopOrigin(origin: string): boolean {
  if (origin === "tauri://localhost" || origin === "https://tauri.localhost" || origin === "http://tauri.localhost") {
    return true;
  }

  try {
    const parsed = new URL(origin);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

async function allowAdvancedWebEntryApi(request: express.Request): Promise<boolean> {
  if (SHELL_MODE !== "desktop" || !API_ONLY) return false;
  if (!isLoopbackAddress(request.socket.remoteAddress) || !isLoopbackHost(request.hostname)) return false;
  if (!isSameMaintenanceOrigin(request)) return false;
  return (await repository.getSettings()).desktop.advancedWebEntry;
}

async function allowAdvancedWebEntryPage(request: express.Request): Promise<boolean> {
  if (SHELL_MODE !== "desktop" || !API_ONLY) return false;
  if (!isLoopbackAddress(request.socket.remoteAddress) || !isLoopbackHost(request.hostname)) return false;
  return (await repository.getSettings()).desktop.advancedWebEntry;
}

function isSameMaintenanceOrigin(request: express.Request): boolean {
  const origin = request.header("origin");
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:")
      && isLoopbackHost(parsed.hostname)
      && parsed.port === String(PORT)
    );
  } catch {
    return false;
  }
}

function isLoopbackHost(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

function isLoopbackAddress(value: string | undefined): boolean {
  if (!value) return false;
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

const extensionUploadBody = express.raw({ type: "application/octet-stream", limit: EXTENSION_UPLOAD_LIMIT });

// An optional `targetChannel` on a browser-core mutation. Absent means "the active channel", which is
// what every caller before the two-channel panel meant; anything else is refused rather than guessed.
function targetChannelBody(body: unknown): "official" | "private" | undefined {
  const value = typeof body === "object" && body && "targetChannel" in body ? (body as { targetChannel?: unknown }).targetChannel : undefined;
  if (value === undefined) return undefined;
  if (value !== "official" && value !== "private") throw Object.assign(new Error("A valid target channel is required."), { status: 400 });
  return value;
}

function sendError(response: express.Response, error: unknown): void {
  const status = typeof error === "object" && error && "status" in error ? Number(error.status) : 500;
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : undefined;
  const usage = typeof error === "object" && error && "usage" in error ? error.usage : undefined;
  const candidates = typeof error === "object" && error && "candidates" in error ? error.candidates : undefined;
  const matchBy = typeof error === "object" && error && "matchBy" in error ? error.matchBy : undefined;
  const permissions = typeof error === "object" && error && "permissions" in error ? error.permissions : undefined;
  const params = typeof error === "object" && error && "params" in error ? error.params : undefined;
  response.status(Number.isFinite(status) ? status : 500).json({
    error: (error as Error).message || "未知错误",
    ...(code ? { code } : {}),
    ...(params ? { params } : {}),
    ...(usage ? { usage } : {}),
    ...(candidates ? { candidates } : {}),
    ...(matchBy ? { matchBy } : {}),
    ...(permissions ? { permissions } : {}),
  });
}

async function createApp(): Promise<express.Express> {
  const app = express();
  const allowedHosts = parseAllowedHosts(ALLOWED_HOSTS);
  app.use("/api", desktopSidecarCors);
  // Ahead of the body parser and every route: a refused request must not reach either.
  app.use("/api", createApiRequestGuard({
    allowedHosts,
    isTrustedOrigin: (origin) => SHELL_MODE === "desktop" && isAllowedDesktopOrigin(origin),
  }));
  // A pasted Clash/mihomo YAML can be far larger than a list of share links; the cap stays in step
  // with the 4 MB a downloaded subscription body may reach.
  app.use(express.json({ limit: "4mb" }));
  app.use("/api", requireDesktopToken);
  app.use("/api", refuseChangesUntilRecovered);

  app.get("/api/state", async (_request, response) => {
    try {
      response.json(await panelState());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/settings", async (_request, response) => {
    try {
      response.json(await repository.getSettings());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/settings", async (request, response) => {
    try {
      const settings = await binaryService.saveSettingsPatch(request.body ?? {});
      extensionAcquisitionService.settingsChanged(settings);
      extensionAcquisitionSessionService.settingsChanged(settings);
      extensionService.settingsChanged(settings);
      response.json(settings);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.use(
    "/api/extension-acquisition",
    createExtensionAcquisitionRouter({
      capabilities: () => extensionAcquisitionService.capabilities(),
      search: (request, signal) => extensionAcquisitionService.search(request, signal),
      resolve: (request) => extensionAcquisitionService.resolve(request),
      detail: (storeId, signal) => extensionAcquisitionService.detail(storeId, signal),
      createSession: (request) => extensionAcquisitionSessionService.create(request),
      listSessions: () => extensionAcquisitionSessionService.list(),
      getSession: (sessionId) => extensionAcquisitionSessionService.get(sessionId),
      cancelSession: (sessionId) => extensionAcquisitionSessionService.cancel(sessionId),
      confirmSession: (sessionId, request) => extensionAcquisitionSessionService.confirm(sessionId, request),
      transitionUpdateProvider: (extensionId, providerId, signal) => (
        extensionService.transitionUpdateProvider(extensionId, providerId, signal)
      ),
    }),
  );

  app.get("/api/storage/info", async (_request, response) => {
    try {
      response.json(await repository.getInfo());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/storage/browser-data/prune", async (_request, response) => {
    try {
      // A restore or a package import creates `browser-data/<id>` before the row that names it exists, so
      // in that window every directory it has laid down matches this route's definition of an orphan — and
      // this route would answer by deleting the data being restored. The two flows sit behind modal
      // dialogs in the panel, so only a direct API call can overlap them, but that is enough: the loss is
      // not recoverable. Refused loudly rather than deferred, the way clearCache refuses over a running
      // session (server/services/binaryService.ts) — a prune is an explicit request, and reporting a
      // successful cleanup that ate a restore is the worse outcome.
      if (appBackupService.hasRestoreInFlight() || environmentPackageService.hasImportInFlight()) {
        throw Object.assign(new Error("正在恢复或导入环境数据，请等它完成后再清理 browser-data 目录"), {
          status: 409,
          code: "ENVIRONMENT_DATA_OPERATION_IN_PROGRESS",
        });
      }
      // Passed as a resolver, not as a list: the service lists the directories first and only then asks for
      // the registered ids, and that order is what makes an environment created while this route runs safe.
      // Reading the ids here would miss one registered a moment later, while the readdir that followed
      // already saw its brand new data directory — and that directory would be deleted as an orphan.
      //
      // Trashed environments must count as known too: their directories are what restoreEnvironment brings
      // a profile back to, so a prune that only knew the active ids would delete exactly the data a
      // restore needs.
      response.json(await environmentDataService.pruneOrphanEnvironmentData(async () => {
        const [environments, trashed] = await Promise.all([
          repository.listEnvironments(),
          repository.listTrashEnvironments(),
        ]);
        return [
          ...environments.map((environment) => environment.id),
          ...trashed.map((item) => item.environment.id),
          ...sessionService.profileIdsHoldingRuntime(),
        ];
      }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/desktop/runtime", (_request, response) => {
    response.json(desktopRuntimeService.info());
  });

  app.post("/api/desktop/shutdown", requireDesktopShellToken, (_request, response) => {
    dataMutationCoordinator.close("shutdown");
    // The shell kills a sidecar that takes too long; this tells it that a data operation is still running.
    if (dataMutationCoordinator.activeReason()) {
      response.setHeader("X-CBPanel-Shutdown-Wait", String(SHUTDOWN_DATA_OPERATION_WAIT_SECONDS));
    }
    response.status(202).json({ ok: true });
    setImmediate(() => {
      void shutdown().finally(() => process.exit(0));
    });
  });

  app.get("/api/environments", async (_request, response) => {
    try {
      response.json(await repository.listEnvironments());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments", async (request, response) => {
    try {
      response.status(201).json(await withEnvironmentRelationMutation(() => repository.createEnvironment(request.body ?? {})));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/batch-update", async (request, response) => {
    try {
      const environmentIds = Array.isArray(request.body?.environmentIds) ? request.body.environmentIds : [];
      const patch = request.body?.patch ?? {};
      const updated: BrowserEnvironment[] = [];
      await withEnvironmentRelationMutation(async () => {
        for (const environmentId of environmentIds) {
          updated.push(await repository.updateEnvironment(String(environmentId), patch));
        }
      });
      response.json(updated);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/environments/export", async (request, response) => {
    try {
      const scope = request.query.scope === "trash" || request.query.scope === "all" ? request.query.scope : "active";
      const includeSecrets = request.query.secrets === "full";
      const active = scope === "trash" ? [] : await repository.listEnvironments();
      const trash = scope === "active" ? [] : await repository.listTrashEnvironments();
      response.setHeader("Content-Disposition", "attachment; filename=cbpanel-environments.json");
      const maskEnvironment = (environment: Awaited<ReturnType<typeof repository.listEnvironments>>[number]) => ({
        ...environment,
        runtimeProfile: includeSecrets ? environment.runtimeProfile : maskProfileSecrets(environment.runtimeProfile),
      });
      response.json({
        schemaVersion: 2,
        scope,
        exportedAt: new Date().toISOString(),
        environments: active.map(maskEnvironment),
        trash: trash.map((item) => ({
          ...item,
          environment: maskEnvironment(item.environment),
        })),
        groups: await repository.listGroups(),
        tags: await repository.listTags(),
        proxies: await repository.listProxies({ includeSecrets }),
        extensions: await repository.listExtensions(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/import", async (request, response) => {
    try {
      const incoming = request.body as { profiles?: unknown[]; environments?: Array<{ runtimeProfile?: unknown }> };
      const profiles = Array.isArray(incoming.profiles)
        ? incoming.profiles
        : Array.isArray(incoming.environments)
          ? incoming.environments.map((environment) => environment.runtimeProfile ?? environment)
          : undefined;
      if (!profiles) {
        throw Object.assign(new Error("导入文件缺少 profiles 或 environments 数组"), { status: 400 });
      }
      const result = await repository.importProfiles(profiles);
      response.json({
        imported: result.imported,
        environments: await repository.listEnvironments(),
        credentialsRequired: result.credentialsRequired,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environment-packages/export", (request, response) => {
    try {
      assertNoDataOperationInFlight();
      const outputPath = typeof request.body?.outputPath === "string" ? request.body.outputPath.trim() : "";
      if (!outputPath) throw Object.assign(new Error("Environment package output path is required."), { status: 400 });
      const environmentIds = Array.isArray(request.body?.environmentIds)
        ? request.body.environmentIds.map((id: unknown) => String(id)).filter(Boolean)
        : undefined;
      const operation = environmentPackageService.startExport({ environmentIds, outputPath });
      response.status(202).json({ operationId: operation.id, operation });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environment-packages/import", (request, response) => {
    try {
      assertNoDataOperationInFlight();
      const inputPath = typeof request.body?.inputPath === "string" ? request.body.inputPath.trim() : "";
      if (!inputPath) throw Object.assign(new Error("Environment package input path is required."), { status: 400 });
      const operation = environmentPackageService.startImport({ inputPath });
      response.status(202).json({ operationId: operation.id, operation });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/environment-packages/operations/:id", (request, response) => {
    const operation = environmentPackageService.getOperation(request.params.id);
    if (!operation) {
      response.status(404).json({ error: "Environment package operation does not exist." });
      return;
    }
    response.json(operation);
  });

  app.post("/api/app-backups/export", (request, response) => {
    try {
      assertNoDataOperationInFlight();
      const outputPath = typeof request.body?.outputPath === "string" ? request.body.outputPath.trim() : "";
      if (!outputPath) throw Object.assign(new Error("App backup output path is required."), { status: 400 });
      const operation = appBackupService.startExport({ outputPath });
      response.status(202).json({ operationId: operation.id, operation });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/app-backups/restore", (request, response) => {
    try {
      assertNoDataOperationInFlight();
      const inputPath = typeof request.body?.inputPath === "string" ? request.body.inputPath.trim() : "";
      if (!inputPath) throw Object.assign(new Error("App backup input path is required."), { status: 400 });
      const operation = appBackupService.startRestore({ inputPath });
      response.status(202).json({ operationId: operation.id, operation });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/app-backups/operations/:id", (request, response) => {
    const operation = appBackupService.getOperation(request.params.id);
    if (!operation) {
      response.status(404).json({ error: "App backup operation does not exist." });
      return;
    }
    response.json(operation);
  });

  app.get("/api/environments/:id", async (request, response) => {
    try {
      const environment = await repository.getEnvironment(request.params.id);
      if (!environment || environment.deletedAt) throw Object.assign(new Error("环境不存在"), { status: 404 });
      response.json(environment);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/environments/:id", async (request, response) => {
    try {
      response.json(await withEnvironmentRelationMutation(() => repository.updateEnvironment(request.params.id, request.body ?? {})));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/:id/duplicate", async (request, response) => {
    try {
      response.status(201).json(await withEnvironmentRelationMutation(() => repository.duplicateEnvironment(request.params.id)));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/environments/:id", async (request, response) => {
    try {
      if (sessionService.hasActiveSession(request.params.id)) {
        throw Object.assign(new Error("先停止运行中的会话，再删除环境"), { status: 409 });
      }
      await withEnvironmentRelationMutation(() => repository.softDeleteEnvironment(request.params.id));
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/:id/launch", async (request, response) => {
    try {
      response.json(await launchProfileFromRequest(
        request.params.id,
        request.body,
        (profileId) => repository.getProfile(profileId),
        sessionService,
        "环境不存在",
      ));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/:id/preflight", async (request, response) => {
    try {
      const profile = await repository.getProfile(request.params.id);
      if (!profile) throw Object.assign(new Error("环境不存在"), { status: 404 });
      response.json(await sessionService.preflight(profile));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/:id/network-check", async (request, response) => {
    try {
      const environment = await repository.getEnvironment(request.params.id);
      const profile = await repository.getProfile(request.params.id);
      if (!environment || environment.deletedAt || !profile) {
        throw Object.assign(new Error("环境不存在"), { status: 404 });
      }

      response.json(await checkProfileNetwork(profile));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/environments/:id/stop", async (request, response) => {
    try {
      response.json(await stopProfileFromRequest(request.params.id, request.body, sessionService));
    } catch (error) {
      sendError(response, error);
    }
  });

  // Rotates a persistent profile's identity by dropping the seed file the wrapper wrote, which is what
  // the upstream docs describe. The stored profile is not touched: it is the wrapper that regenerates.
  // The delete lands in the same `<browser-data>/<id>` tree a backup restore or a package import may be
  // populating, so those two flows hold it off the way every other browser-data mutation does.
  app.post("/api/environments/:id/rotate-identity", async (request, response) => {
    try {
      assertNoDataOperationInFlight();
      const profile = await repository.getProfile(request.params.id);
      if (!profile) throw Object.assign(new Error("环境不存在"), { status: 404 });
      if (profile.mode !== "persistent") {
        throw Object.assign(new Error("临时环境每次启动都会生成新身份，无需重置。"), {
          status: 409,
          code: "IDENTITY_ROTATION_EPHEMERAL",
        });
      }
      response.json(await sessionService.rotateIdentity(profile));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/groups", async (_request, response) => {
    try {
      response.json(await repository.listGroups());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/groups", async (request, response) => {
    try {
      response.status(201).json(await repository.createGroup(request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/groups/:id", async (request, response) => {
    try {
      response.json(await repository.updateGroup(request.params.id, request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/groups/:id", async (request, response) => {
    try {
      await repository.deleteGroup(request.params.id);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/groups/:id/merge", async (request, response) => {
    try {
      response.json(await repository.mergeGroup(request.params.id, String(request.body?.targetId ?? "")));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/tags", async (_request, response) => {
    try {
      response.json(await repository.listTags());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/tags", async (request, response) => {
    try {
      response.status(201).json(await repository.createTag(request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/tags/:id", async (request, response) => {
    try {
      response.json(await repository.updateTag(request.params.id, request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/tags/:id", async (request, response) => {
    try {
      await repository.deleteTag(request.params.id);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/tags/:id/merge", async (request, response) => {
    try {
      response.json(await repository.mergeTag(request.params.id, String(request.body?.targetId ?? "")));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/tags/batch-assign", async (request, response) => {
    try {
      response.json(await repository.assignTags(request.body?.environmentIds ?? [], request.body?.tagIds ?? []));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/tags/batch-remove", async (request, response) => {
    try {
      response.json(await repository.removeTags(request.body?.environmentIds ?? [], request.body?.tagIds ?? []));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/proxies", async (_request, response) => {
    try {
      response.json(await repository.listProxies());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/proxies/:id", async (request, response) => {
    try {
      const includeSecrets = request.query.secrets === "1" || request.query.secrets === "true";
      const proxy = (await repository.listProxies({ includeSecrets })).find((item) => item.id === request.params.id);
      if (!proxy) throw Object.assign(new Error("Proxy not found"), { status: 404 });
      response.json(proxy);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxies", async (request, response) => {
    try {
      response.status(201).json(await repository.createProxy(request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/proxies/:id", async (request, response) => {
    try {
      response.json(await repository.updateProxy(request.params.id, request.body ?? {}));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxies/:id/duplicate", async (request, response) => {
    try {
      response.status(201).json(await repository.duplicateProxy(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/proxies/:id", async (request, response) => {
    try {
      await repository.deleteProxy(request.params.id);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxies/:id/replace-references", async (request, response) => {
    try {
      const targetId = typeof request.body?.targetId === "string" && request.body.targetId.trim() ? request.body.targetId : undefined;
      // `direct` is the user's explicit choice of launching without a proxy. Leaving both out only unbinds,
      // and the environments then refuse to launch until a proxy or a direct connection is chosen.
      response.json(await repository.replaceProxyReferences(request.params.id, targetId, { direct: request.body?.direct === true }));
    } catch (error) {
      sendError(response, error);
    }
  });

  // Share links pasted or a subscription body: every parsable node becomes a library entry, plain
  // socks/http links as native proxies and everything else as an xray node. Links already in the
  // library are skipped so a re-imported subscription does not duplicate it.
  app.post("/api/proxies/import-links", async (request, response) => {
    try {
      const text = typeof request.body?.text === "string" ? request.body.text : "";
      response.status(201).json(await proxySubscriptionService.importLinks(text));
    } catch (error) {
      sendError(response, error);
    }
  });

  // With `remember`, the address is kept as a subscription whose members are the imported nodes,
  // so a later refresh can replace them; without it the nodes are ordinary standalone proxies.
  app.post("/api/proxies/import-subscription", async (request, response) => {
    try {
      const url = typeof request.body?.url === "string" ? request.body.url.trim() : "";
      const remember = request.body?.remember === true
        ? {
            name: typeof request.body?.name === "string" ? request.body.name : undefined,
            autoRefresh: request.body?.autoRefresh === true,
            refreshIntervalHours: typeof request.body?.refreshIntervalHours === "number" ? request.body.refreshIntervalHours : undefined,
            excludeKeywords: typeof request.body?.excludeKeywords === "string" ? request.body.excludeKeywords : undefined,
          }
        : undefined;
      response.status(201).json(await proxySubscriptionService.importSubscription(url, { remember }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/proxy-subscriptions", async (_request, response) => {
    try {
      response.json(await repository.listProxySubscriptions());
    } catch (error) {
      sendError(response, error);
    }
  });

  // Remembering an address reads it once right away; an address that cannot be read is not kept.
  app.post("/api/proxy-subscriptions", async (request, response) => {
    try {
      response.status(201).json(await proxySubscriptionService.createSubscription(proxySubscriptionInputFrom(request.body)));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxy-subscriptions/refresh-all", async (_request, response) => {
    try {
      response.json({ results: await proxySubscriptionService.refreshAll() });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/proxy-subscriptions/:id", async (request, response) => {
    try {
      const includeSecrets = request.query.secrets === "1";
      const subscription = await repository.getProxySubscription(request.params.id, { includeSecrets });
      if (!subscription) {
        response.status(404).json({ error: "订阅不存在" });
        return;
      }
      response.json(subscription);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/proxy-subscriptions/:id", async (request, response) => {
    try {
      response.json(await repository.updateProxySubscription(request.params.id, proxySubscriptionInputFrom(request.body)));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxy-subscriptions/:id/refresh", async (request, response) => {
    try {
      response.json(await proxySubscriptionService.refresh(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  // `?proxies=delete` removes the members nothing uses; the default keeps every member as a standalone proxy.
  app.delete("/api/proxy-subscriptions/:id", async (request, response) => {
    try {
      const proxies = request.query.proxies === "delete" ? "delete" : "keep";
      response.json(await repository.deleteProxySubscription(request.params.id, { proxies }));
    } catch (error) {
      sendError(response, error);
    }
  });

  // Batch routes sit ahead of the `:id` routes on purpose: Express would otherwise read "batch" as an id.
  //
  // The response is JSON Lines when the client asks for it (`Accept: application/x-ndjson`): one
  // `{id,result}` per line as soon as that proxy answers, then a final `{done:true}`. Without it the
  // whole array arrives together, after the slowest node — which is what made a batch look like it
  // returned "all results at the end" no matter how the work was scheduled.
  app.post("/api/proxies/batch/check", async (request, response) => {
    const controller = new AbortController();
    const { signal } = controller;
    response.once("close", () => {
      if (!response.writableEnded) controller.abort();
    });
    try {
      const ids = readProxyIdList(request.body?.ids);
      const settings = await repository.getSettings();
      if (signal.aborted) return;
      const stream = wantsNdjson(request);
      if (stream) {
        response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Accel-Buffering", "no");
        response.flushHeaders();
      }
      // Start counts are opt-in: existing stream consumers expect only result rows and done.
      let started = 0;
      const results = await proxyCheckPool.run(ids, signal, async (id) => {
        if (stream && request.body.progress === true) response.write(`${JSON.stringify({ started: ++started })}\n`);
        const row = await checkProxyById(id, settings.networkTrace, signal);
        if (stream && !signal.aborted) response.write(`${JSON.stringify(row)}\n`);
        return row;
      });
      if (signal.aborted) return;
      if (stream) response.end(`${JSON.stringify({ done: true })}\n`);
      else response.json({ results });
    } catch (error) {
      if (signal.aborted) return;
      if (response.headersSent) response.end(`${JSON.stringify({ done: true, error: (error as Error).message })}\n`);
      else sendError(response, error);
    }
  });

  // Referenced proxies are reported rather than force-unbound: a batch is not the place to silently
  // change which proxy an environment launches through.
  app.post("/api/proxies/batch/delete", async (request, response) => {
    try {
      const ids = readProxyIdList(request.body?.ids);
      const result: ProxyBatchDeleteResult = { deleted: [], blocked: [] };
      const names = new Map((await repository.listProxies()).map((proxy) => [proxy.id, proxy.name]));
      for (const id of ids) {
        try {
          await repository.deleteProxy(id);
          result.deleted.push(id);
        } catch (error) {
          const failure = error as { code?: string; status?: number; usage?: { count?: number } };
          if (failure.code === "REFERENCE_CONFLICT") {
            result.blocked.push({ id, name: names.get(id) ?? id, count: failure.usage?.count ?? 0 });
            continue;
          }
          if (failure.status === 404) continue;
          throw error;
        }
      }
      response.json(result);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxies/:id/check", async (request, response) => {
    try {
      const proxy = await findProxyWithSecrets(request.params.id);
      try {
        const settings = await repository.getSettings();
        const result = await withProxyThroughEngine(proxySettingsFrom(proxy), (effectiveProxy) => proxyService.check(effectiveProxy, {
          traceSettings: settings.networkTrace,
          source: "proxy-check",
        }));
        await repository.saveProxyCheckResult(request.params.id, result);
        response.json(result);
      } catch (error) {
        await repository.saveProxyCheckResult(request.params.id, {
          checkedAt: new Date().toISOString(),
          ok: false,
          source: "proxy-check",
          error: (error as Error).message,
        });
        throw error;
      }
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/extensions", async (_request, response) => {
    try {
      response.json(await repository.listExtensions());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/extensions/:id", async (request, response) => {
    try {
      const patch = readExtensionPreferencePatch(request.body);
      response.json(await extensionService.updatePreferences(request.params.id, patch));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/extensions/:id", async (request, response) => {
    try {
      await extensionService.deleteExtension(request.params.id);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/import-directory", async (request, response) => {
    try {
      const mode = readDirectoryMode(request.body?.mode);
      const conflict = readImportConflictOptions(request.body);
      response.status(201).json(await extensionService.importDirectory(String(request.body?.path ?? ""), mode, conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/import-directory/preview", async (request, response) => {
    try {
      response.json(await extensionService.previewDirectory(String(request.body?.path ?? "")));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/import-directories", async (request, response) => {
    try {
      const paths = Array.isArray(request.body?.paths) ? request.body.paths.map((item: unknown) => String(item)) : [];
      const conflict = readImportConflictOptions(request.body);
      response.status(201).json(await extensionService.importDirectories(paths, readDirectoryMode(request.body?.mode), conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/import-zip", async (request, response) => {
    try {
      const conflict = readImportConflictOptions(request.body);
      response.status(201).json(await extensionService.importZip(String(request.body?.path ?? ""), conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/import-crx", async (request, response) => {
    try {
      const conflict = readImportConflictOptions(request.body);
      response.status(201).json(await extensionService.importCrx(String(request.body?.path ?? ""), conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/upload-zip", extensionUploadBody, async (request, response) => {
    try {
      const conflict = readImportConflictHeaders(request.headers as Record<string, unknown>);
      response.status(201).json(await extensionService.importUploadedArchive(readUploadedArchive(request.body), "zip", conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/upload-crx", extensionUploadBody, async (request, response) => {
    try {
      const conflict = readImportConflictHeaders(request.headers as Record<string, unknown>);
      response.status(201).json(await extensionService.importUploadedArchive(readUploadedArchive(request.body), "crx", conflict));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/install", async (request, response) => {
    try {
      response.json(await extensionService.install(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/check", async (request, response) => {
    try {
      response.json(await extensionService.check(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/extensions/:id/icon", async (request, response) => {
    try {
      const asset = await extensionService.readIconAsset(request.params.id);
      // Freshness is keyed on the entity's updatedAt by the client cache, so never store this.
      response.set("Cache-Control", "no-store");
      // A manifest without icons is an ordinary state, not a failure: 204 keeps it out of the
      // client's console while the cache still records "no icon, do not ask again".
      if (!asset) {
        response.status(204).end();
        return;
      }
      response.json(asset);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/check-update", async (request, response) => {
    try {
      const extension = await repository.getExtension(request.params.id);
      if (extension?.updateProviderId && extension.storeIdentity?.namespace === "chrome-web-store") {
        const settings = await repository.getSettings();
        const providerEnabled = settings.extensionAcquisition.artifactProviderId === extension.updateProviderId;
        if (!providerEnabled) {
          response.json(await extensionService.recordRemoteUpdateObservation(
            extension.id,
            extension.updateProviderId,
            { status: "provider-disabled" },
          ));
          return;
        }
        response.status(202).json(await extensionAcquisitionSessionService.create({
          namespace: "chrome-web-store",
          storeId: extension.storeIdentity.storeId,
          artifactProviderId: extension.updateProviderId,
          purpose: "update",
          targetExtensionId: extension.id,
        }));
        return;
      }
      response.json(await extensionService.checkUpdate(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/update", async (request, response) => {
    try {
      const approveAddedPermissions = readApprovedAddedPermissions(request.body?.approveAddedPermissions);
      response.json(await extensionService.update(request.params.id, { approveAddedPermissions }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/reinstall", async (request, response) => {
    try {
      response.json(await extensionService.reinstall(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/migrate-identity", async (request, response) => {
    try {
      response.json(await extensionService.migrateIdentity(request.params.id));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/bind-environments", async (request, response) => {
    try {
      const environmentIds = readBindEnvironmentIds(request.body?.environmentIds);
      response.json(await extensionService.bindToEnvironments(request.params.id, environmentIds));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/extensions/:id/unbind-environments", async (request, response) => {
    try {
      const environmentIds = readUnbindEnvironmentIds(request.body?.environmentIds);
      response.json(await extensionService.unbindFromEnvironments(request.params.id, environmentIds));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/trash/environments", async (_request, response) => {
    try {
      response.json(await repository.listTrashEnvironments());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/trash/environments/:id/restore", async (request, response) => {
    try {
      response.json(await withEnvironmentRelationMutation(() => repository.restoreEnvironment(request.params.id)));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/trash/environments/:id", async (request, response) => {
    try {
      // profileIdsHoldingRuntime, not hasActiveSession: this route deletes files, and the rule every rm
      // path follows is that a stop whose close was never confirmed still counts as holding them.
      // hasActiveSession answers the other question — "may this profile be launched" — and lets exactly
      // that session through. Refused loudly because this is the one row the user pointed at.
      if (sessionService.profileIdsHoldingRuntime().has(request.params.id)) {
        throw Object.assign(new Error("先停止运行中的会话，再永久删除环境"), { status: 409 });
      }
      await withEnvironmentRelationMutation(() => repository.permanentlyDeleteEnvironment(request.params.id));
      // Best-effort, and strictly after the rows are gone: a directory a live browser still holds must
      // not turn a delete that already committed into a failure. What survives stays reclaimable through
      // the browser-data prune action, which is the only place this route could report it anyway.
      await environmentDataService.removeEnvironmentData([request.params.id]);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/trash/environments", async (_request, response) => {
    try {
      // The ids must be read before the rows are deleted; afterwards nothing names the directories left
      // behind. `deleted` stays in the response because the trash view reports its count.
      const trashedIds = (await repository.listTrashEnvironments()).map((item) => item.environment.id);
      const cleared = await withEnvironmentRelationMutation(() => repository.clearTrashEnvironments());
      // Deliberately not the 409 the single delete raises: this is a batch the user asked to empty, and one
      // session stuck in an unconfirmed close would otherwise block reclaiming every other environment's
      // data. The rows all go; the held directories are skipped and reported, and the browser-data prune
      // reclaims them once the process is gone. Same split as `clearCache` (refuses, explicit request)
      // against `pruneToSingleBuild` (defers, side effect) in server/services/binaryService.ts.
      //
      // Read after the rows are gone rather than before, so it is the freshest answer available at the
      // moment of the rm. A trashed environment cannot be launched, so waiting can only drop an id from
      // this set, never add one.
      const cleanup = await environmentDataService.removeEnvironmentData(trashedIds, sessionService.profileIdsHoldingRuntime());
      response.json({ ...cleared, dataRemoved: cleanup.removed.length, warnings: cleanup.warnings });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/system/diagnostics", async (request, response) => {
    try {
      // A proxy id, never a proxy URL: the id is not a secret and is safe in a query string, while the
      // credentials stay server-side. Absent means "do not resolve", which keeps this route free of
      // network calls exactly as before.
      const proxyId = typeof request.query.proxyId === "string" ? request.query.proxyId.trim() : "";
      if (!proxyId) {
        response.json(await systemDiagnostics());
        return;
      }
      const proxy = await findProxyWithSecrets(proxyId);
      response.json(await withProxyThroughEngine(proxySettingsFrom(proxy), async (effectiveProxy) => {
        const proxyUrl = buildProxyUrl({ ...defaultProfile().proxy, ...effectiveProxy });
        if (!proxyUrl) throw Object.assign(new Error("代理配置不完整"), { status: 400 });
        return systemDiagnostics(proxyUrl);
      }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/xray", async (_request, response) => {
    try {
      response.json(await xrayService.readStatus());
    } catch (error) {
      sendError(response, error);
    }
  });

  // Install and update are one operation: the latest release replaces whatever build is there.
  app.post("/api/xray/install", async (_request, response) => {
    try {
      response.json(await xrayService.install());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/xray/check-update", async (_request, response) => {
    try {
      const check = await xrayService.checkUpdate();
      response.json({ check, status: await xrayService.readStatus() });
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/xray/operation/cancel", (_request, response) => {
    response.json({ cancelled: xrayService.cancelOperation() });
  });

  app.get("/api/app-update", async (_request, response) => {
    try {
      response.json(await appUpdateService.read());
    } catch (error) {
      sendError(response, error);
    }
  });

  // A failed check is a 200 with `error` on the payload, the same shape as /api/xray/check-update:
  // the request succeeded, the answer is "could not determine".
  app.post("/api/app-update/check", async (_request, response) => {
    try {
      response.json(await appUpdateService.check());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles", async (request, response) => {
    try {
      const profile = await repository.createProfile(normalizeProfile(defaultProfile(request.body ?? {})));
      response.status(201).json(profile);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.put("/api/profiles/:id", async (request, response) => {
    try {
      const updated = await repository.updateProfile(request.params.id, request.body ?? {});
      response.json(updated);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles/:id/duplicate", async (request, response) => {
    try {
      const copy = await repository.duplicateProfile(request.params.id);
      response.status(201).json(copy);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/profiles/:id", async (request, response) => {
    try {
      if (sessionService.hasActiveSession(request.params.id)) {
        throw Object.assign(new Error("先停止运行中的会话，再删除配置"), { status: 409 });
      }
      await repository.deleteProfile(request.params.id);
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/profiles/export", async (_request, response) => {
    try {
      response.setHeader("Content-Disposition", "attachment; filename=cbpanel-profiles.json");
      response.json(await repository.exportProfiles());
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles/import", async (request, response) => {
    try {
      const incoming = request.body as { profiles?: unknown[] };
      if (!Array.isArray(incoming.profiles)) {
        throw Object.assign(new Error("导入文件缺少 profiles 数组"), { status: 400 });
      }
      response.json(await repository.importProfiles(incoming.profiles));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles/:id/launch", async (request, response) => {
    try {
      response.json(await launchProfileFromRequest(
        request.params.id,
        request.body,
        (profileId) => repository.getProfile(profileId),
        sessionService,
        "配置不存在",
      ));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles/:id/preflight", async (request, response) => {
    try {
      const profile = await repository.getProfile(request.params.id);
      if (!profile) throw Object.assign(new Error("配置不存在"), { status: 404 });
      response.json(await sessionService.preflight(profile));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/profiles/:id/stop", async (request, response) => {
    try {
      response.json(await stopProfileFromRequest(request.params.id, request.body, sessionService));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/sessions", (_request, response) => {
    response.json(sessionService.listSessions());
  });

  app.get("/api/binary", async (_request, response) => {
    try {
      response.json(await binaryService.readPublicInfo());
    } catch (error) {
      sendError(response, error);
    }
  });

  if (RELEASE_SMOKE) {
    app.get("/api/release-smoke/dependencies", async (_request, response) => {
      try {
        response.json(await releaseSmokeDependencyHealth());
      } catch (error) {
        sendError(response, error);
      }
    });
  }

  app.post("/api/binary/install", async (request, response) => {
    try {
      response.json(await binaryService.install({ targetChannel: targetChannelBody(request.body) }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/binary/update", async (request, response) => {
    try {
      response.json(await binaryService.update({ targetChannel: targetChannelBody(request.body) }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/binary/clear-cache", async (request, response) => {
    try {
      response.json(await binaryService.clearCache({ targetChannel: targetChannelBody(request.body) }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/browser-core", async (_request, response) => {
    try {
      response.json((await binaryService.readPublicInfo()).core);
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/browser-core/target-version", async (_request, response) => {
    try {
      response.json(await binaryService.readTargetVersion());
    } catch (error) {
      response.status(502).json({ error: (error as Error).message });
    }
  });

  app.post("/api/browser-core/check-update", async (request, response) => {
    try {
      response.json(await binaryService.checkUpdate({ targetChannel: targetChannelBody(request.body) }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.get("/api/browser-core/private/releases", async (request, response) => {
    try {
      const repositoryUrl = typeof request.query.repositoryUrl === "string" ? request.query.repositoryUrl.trim() : "";
      response.json(await binaryService.listPrivateReleases(repositoryUrl || undefined));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/browser-core/private/test", async (request, response) => {
    try {
      const current = await repository.getSettings();
      const repositoryUrl = typeof request.body?.repositoryUrl === "string" ? request.body.repositoryUrl.trim() : current.binary.privateRepositoryUrl;
      response.json(await binaryService.testPrivateConfiguration(repositoryUrl, typeof request.body?.token === "string" ? request.body.token : undefined));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/browser-core/private/install", async (request, response) => {
    try {
      const releaseId = request.body?.releaseId;
      if (releaseId !== undefined && (!Number.isSafeInteger(releaseId) || releaseId <= 0)) throw Object.assign(new Error("A valid private release ID is required."), { status: 400 });
      response.json(await binaryService.installPrivateRelease(typeof request.body?.version === "string" ? request.body.version : undefined, {
        repositoryUrl: typeof request.body?.repositoryUrl === "string" ? request.body.repositoryUrl : undefined,
        releaseId,
      }, { activate: true }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.delete("/api/browser-core/private/token", async (_request, response) => {
    try {
      await binaryService.savePrivateRepositoryToken("");
      response.json({ configured: Boolean(await privateCoreSecrets.read()) });
    } catch (error) { sendError(response, error); }
  });

  app.post("/api/browser-core/channel/activate", async (request, response) => {
    try {
      if (!["private", "official"].includes(request.body?.channel) || !["online", "offline"].includes(request.body?.mode)) throw Object.assign(new Error("A valid core channel and mode are required."), { status: 400 });
      const channel = request.body.channel as "private" | "official";
      const mode = request.body.mode as "online" | "offline";
      const expectedVersion = request.body?.expectedVersion;
      if (expectedVersion !== undefined && (typeof expectedVersion !== "string" || !/^\d+(?:\.\d+){2,4}$/.test(expectedVersion) || expectedVersion.split(".").some((part) => !Number.isSafeInteger(Number(part))))) throw Object.assign(new Error("A valid prepared core version is required."), { status: 400 });
      response.json(await binaryService.activateChannel(channel, mode, expectedVersion));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/browser-core/operation/cancel", (_request, response) => {
    // Synchronous: the abort is signalled here, and the operation's own request finishes rejecting on its
    // own. Waiting for that would make cancelling as slow as the thing being cancelled.
    response.json(binaryService.cancelOperation());
  });

  app.post("/api/browser-core/import/analyze", async (request, response) => {
    try {
      response.json(await binaryService.analyzeImportZip(String(request.body?.path ?? ""), {
        targetTier: request.body?.targetTier === "pro" ? "pro" : request.body?.targetTier === "free" ? "free" : undefined,
        targetChannel: request.body?.targetChannel === "private" ? "private" : request.body?.targetChannel === "official" ? "official" : undefined,
        versionHint: typeof request.body?.versionHint === "string" ? request.body.versionHint : undefined,
      }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/browser-core/import/install", async (request, response) => {
    try {
      response.json(await binaryService.installImportZip(String(request.body?.path ?? ""), {
        targetTier: request.body?.targetTier === "pro" ? "pro" : request.body?.targetTier === "free" ? "free" : undefined,
        targetChannel: request.body?.targetChannel === "private" ? "private" : request.body?.targetChannel === "official" ? "official" : undefined,
        versionHint: typeof request.body?.versionHint === "string" ? request.body.versionHint : undefined,
      }));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/proxy/check", async (request, response) => {
    try {
      const traceSettings = (await repository.getSettings()).networkTrace;
      response.json(await withProxyThroughEngine(proxySettingsFromRequest(request.body?.proxy), (effectiveProxy) => proxyService.check(effectiveProxy, {
        traceSettings,
        source: "proxy-check",
      })));
    } catch (error) {
      sendError(response, error);
    }
  });

  // The panel's `cloakbrowser info --proxy <url>`: the exit IP plus the timezone and locale a
  // `geoip: true` launch would inject, read from the browser core's own GeoLite2 cache rather than from
  // the trace provider's opinion about the IP. Credentials travel in the body, never a query string, and
  // the result is not persisted — it answers a question about a draft, it is not the proxy's status.
  app.post("/api/proxy/geoip", async (request, response) => {
    try {
      const [settings, geoipDbPath] = await Promise.all([repository.getSettings(), binaryService.resolveGeoipDbPath()]);
      response.json(await withProxyThroughEngine(proxySettingsFromRequest(request.body?.proxy), (effectiveProxy) => proxyService.resolveLaunchGeo(effectiveProxy, {
        traceSettings: settings.networkTrace,
        geoipDbPath,
      })));
    } catch (error) {
      sendError(response, error);
    }
  });

  app.post("/api/network/github-mirrors/check", async (request, response) => {
    try {
      const settings = await repository.getSettings();
      response.json(await githubMirrorProbeService.check(settings, {
        providerId: request.body?.providerId,
        customGithubMirrorPrefix: request.body?.customGithubMirrorPrefix,
      }));
    } catch (error) {
      sendError(response, error);
    }
  });

  if (API_ONLY) {
    let advancedFrontend: express.RequestHandler | undefined;
    app.use(async (request, response, next) => {
      if (request.path.startsWith("/api")) {
        next();
        return;
      }
      try {
        if (!(await allowAdvancedWebEntryPage(request))) {
          next();
          return;
        }
        advancedFrontend ??= await createFrontendMiddleware();
        advancedFrontend(request, response, next);
      } catch (error) {
        sendError(response, error);
      }
    });
    app.get("/", (_request, response) => {
      response.json({
        ok: true,
        shell: SHELL_MODE,
        apiOnly: true,
      });
    });
  } else {
    app.use(await createFrontendMiddleware());
  }

  // Express recognizes error middleware by arity; without it body parser rejections (oversized
  // uploads above all) reach the default handler and answer an HTML page instead of API JSON.
  app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const tooLargeMessage = payloadTooLargeMessage(error);
    if (tooLargeMessage) {
      sendError(response, Object.assign(new Error(tooLargeMessage), { status: 413 }));
      return;
    }
    sendError(response, error);
  });

  return app;
}

async function createFrontendMiddleware(): Promise<express.RequestHandler> {
  if (process.env.NODE_ENV === "production" || PACKAGED_RUNTIME) {
    const distDir = await resolveFrontendDistDir();
    if (!distDir) {
      return (_request, response) => {
        response.status(503).json({
          ok: false,
          shell: SHELL_MODE,
          apiOnly: API_ONLY,
          error: "Frontend assets are not available. Run npm run build before packaging CBPanel.",
        });
      };
    }
    const staticMiddleware = express.static(distDir);
    return (request, response, next) => {
      staticMiddleware(request, response, (error) => {
        if (error) {
          next(error);
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          next();
          return;
        }
        response.sendFile(path.join(distDir, "index.html"));
      });
    };
  }

  const viteModule = "vite";
  const { createServer: createViteServer } = await import(viteModule);
  const vite = await createViteServer({
    server: {
      middlewareMode: true,
      // Vite has a host check of its own, which would refuse the page before the panel's guard is asked.
      allowedHosts: parseAllowedHosts(ALLOWED_HOSTS),
      watch: {
        ignored: isRuntimeDataPath,
      },
    },
    appType: "spa",
    root: ROOT_DIR,
  });
  return vite.middlewares;
}

async function resolveFrontendDistDir(): Promise<string | undefined> {
  const candidates = uniquePaths([
    path.join(ROOT_DIR, "dist"),
    path.join(ROOT_DIR, "..", "dist"),
    path.join(path.dirname(__filename), "..", "..", "dist"),
    path.join(process.cwd(), "dist"),
  ]);
  for (const candidate of candidates) {
    try {
      await fs.access(path.join(candidate, "index.html"));
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.map((item) => path.normalize(item)))];
}

let server: http.Server;
let shutdownPromise: Promise<void> | undefined;
let dataDirectoryLock: DataDirectoryLock | undefined;

async function main(): Promise<void> {
  if (EXIT_WITH_STDIN) {
    watchParentLifetime(() => {
      void shutdown().finally(() => process.exit(0));
    });
  }
  // Before anything reads or cleans up the data directory.
  dataDirectoryLock = await acquireDataDirectoryLock({ dataDir: DATA_DIR, port: PORT, waitMs: DATA_DIR_LOCK_WAIT_MS });
  // A server from 1.0.24 or earlier takes no lock; its port is the only sign that it is still running.
  await assertPortAvailable();
  const { outcome } = await appBackupService.recoverInterruptedRestore();
  if (outcome) console.log(`Interrupted full backup restore was ${outcome}.`);
  await repository.initialize();
  await extensionService.initialize();
  await extensionAcquisitionSessionService.initialize();
  const app = await createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    const onListenError = (error: Error) => reject(listenError(error, HOST, PORT));
    server.once("error", onListenError);
    server.listen(PORT, HOST, () => {
      server.off("error", onListenError);
      resolve();
    });
  });
  console.log(`CBPanel running at http://${HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
  // Only once the port is ours: a second panel on the same data directory must not clear the first one's files.
  void xrayService.sweepInstanceData();
  proxySubscriptionService.startScheduler();
}

async function assertPortAvailable(): Promise<void> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", (error) => reject(listenError(error, HOST, PORT)));
    probe.listen(PORT, HOST, resolve);
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

async function shutdown(): Promise<void> {
  shutdownPromise ??= (async () => {
    dataMutationCoordinator.close("shutdown");
    const dataOperation = dataMutationCoordinator.activeReason();
    if (dataOperation) {
      console.log(`Waiting for a running data operation (${dataOperation}) before exiting.`);
      void dataDirectoryLock?.markFinishing(dataOperation).catch(() => undefined);
    }
    const dataOperationsSettled = dataMutationCoordinator.waitForIdle(SHUTDOWN_DATA_OPERATION_WAIT_SECONDS * 1000);
    proxySubscriptionService.stopScheduler();
    // A first-use GeoIP transfer is the one download that outlives a Stop; nothing will ever read it
    // after shutdown, and leaving it running keeps the process alive until the socket gives up.
    geoipDatabaseService.stop();
    try {
      await sessionService.stopAll();
      // Sessions release their own engines; this catches check instances and anything a wedged close left.
      await xrayService.stopAll();
    } finally {
      // Every caller exits the process next, which would cut a restore off between files and database.
      await dataOperationsSettled;
    }
    repository.close();
    server?.close();
  })();
  return shutdownPromise;
}

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});

void main().catch((error) => {
  console.error(error instanceof StartupError ? error.message : error);
  process.exit(1);
});
