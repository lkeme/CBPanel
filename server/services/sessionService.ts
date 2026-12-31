import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Browser, BrowserContext } from "playwright-core";
import {
  type BrowserProfile,
  type LaunchPreview,
  type ProfilePreflightEnvironment,
  type ProfilePreflightReport,
  type ProfilePreflightXrayEngine,
  type SessionEvent,
  type SessionEventLevel,
  type SessionSummary,
  buildLaunchPreview,
  browserVersionLaunchHints,
  buildSessionLaunchPlan,
  preflightProfile,
  withLocalXrayProxy,
} from "../../src/shared/profile";
import type { BrowserEnvironment, NetworkCheckResult } from "../../src/shared/entities";
import { networkCheckSummaryText } from "../../src/shared/networkCheckDisplay";
import { assertProxyNotRemoved } from "../../src/shared/proxyRemoval";
import { buildWatermarkScript } from "../../src/shared/watermark";
import { buildVoicesScript, voicesSeed } from "../../src/shared/voices";
import type { BrowserCoreTier } from "../../src/shared/browserCore";
import { normalizeSettings, type AppSettings, type RuntimePlatform } from "../../src/shared/settings";
import type { ExtensionLaunchRegistration, ExtensionService } from "./extensionService";
import { browserExitEvent, contextCloseAttempts, watchLastPageClosed } from "./browserContextLifecycle";
import { buildRegistrationPreflightArgs, explicitLaunchGeo, type RegistrationPreflightArgsInput } from "./chromiumLaunchArgs";
import { applyGithubMirrorFetch } from "./githubMirrorFetch";
import { checkRequiredFonts, effectiveFontPersona } from "./hostDiagnostics";
import { GithubMirrorProbeService } from "./githubMirrorProbeService";
import { launchedIdentity, PERSISTENT_SEED_FILE, readPersistentSeed } from "./profileIdentitySeed";

type RuntimeHandle = {
  close: () => Promise<void>;
  /**
   * The close attempt a second Stop makes after the first was never confirmed. It must settle only when
   * the browser has exited. Without one, the retry waits for the first attempt or repeats a failed one.
   */
  restartClose?: () => Promise<void>;
  pageUrl: () => string | undefined;
  ready: Promise<RuntimeReady>;
};

type RuntimeReady = {
  warning?: string;
};

type SecondaryCleanupDiagnostic = {
  event: string;
  detail: string;
};

type ErrorWithSecondaryCleanupDiagnostics = {
  secondaryCleanupDiagnostics?: SecondaryCleanupDiagnostic[];
};

type LaunchInterruption = {
  promise: Promise<void>;
  /** True once Stop (or a failed launch) has resolved the interruption. */
  readonly interrupted: boolean;
  /** Runs now when already interrupted. Returns an unsubscribe for the live case. */
  onInterrupt: (listener: () => void) => () => void;
  resolve: () => void;
};

export type ExtensionRegistrationPreflightProcess = {
  close: () => Promise<void>;
  pageUrl: () => string | undefined;
  clearServiceWorkers: (origins: string[]) => Promise<void>;
  loadUnpackedExtensions: (registrations: ExtensionLaunchRegistration[]) => Promise<void>;
  /** Completes a successful migration only after Browser.close and a natural Chromium exit. */
  finish: () => Promise<void>;
};

type RegistrationPreflightRuntimeHandle = ExtensionRegistrationPreflightProcess;

/** A running Xray engine bound to one session: the local SOCKS5 port the browser was launched with. */
export type SessionXrayHandle = {
  port: number;
  localProxyUrl: string;
  upstream: string;
  preProxy?: string;
  stop: () => Promise<void>;
};

/**
 * The Xray engine as the session service sees it. Injected rather than imported so this file knows
 * nothing about binaries, share links or the proxy library: it asks whether a profile needs the
 * engine, gets a local port back, and points CloakBrowser at that port.
 */
export type SessionXrayBridge = {
  /** Whether this launch goes through the engine; async because the answer can depend on settings and on whether a binary is installed. */
  isRequired: (profile: BrowserProfile) => boolean | Promise<boolean>;
  start: (
    profile: BrowserProfile,
    ownerId: string,
    onEvent: (level: SessionEventLevel, message: string, detail?: string) => void,
    /** Aborted when the launch is stopped, so an engine that is still starting goes away with it. */
    signal: AbortSignal,
  ) => Promise<SessionXrayHandle>;
  preflight: (profile: BrowserProfile) => Promise<ProfilePreflightXrayEngine>;
};

type RunningSession = SessionSummary & {
  runtime?: RuntimeHandle;
  runtimePromise?: Promise<RuntimeHandle>;
  xrayHandle?: SessionXrayHandle;
  registrationPreflightRuntime?: RegistrationPreflightRuntimeHandle;
  registrationPreflightPromise?: Promise<RegistrationPreflightRuntimeHandle>;
  closingByPanel?: boolean;
  launchInterruption: LaunchInterruption;
  launchFailed?: boolean;
  launchCancelled?: boolean;
  runtimeCloseConfirmed?: boolean;
};

// A graceful browser close is one to three seconds' work. When it is not — a renderer that will not exit,
// or a launch that never finished so runtimePromise never settles — an unbounded await left the session in
// "stopping" for ever: that profile could never be launched again, and every managed-cache operation
// stayed blocked behind the session probe with no way out but restarting the panel.
// Kept under the desktop shell's graceful window: src-tauri/src/lib.rs waits 8s after asking the sidecar
// to shut down and then kills it, so a budget above that would have stopAll cut off mid-flight, skipping
// repository.close() and orphaning browsers that were about to exit.
const SESSION_CLOSE_TIMEOUT_MS = 6_000;
const SESSION_FORMAL_LAUNCH_TIMEOUT_MS = 60_000;
const SESSION_LAST_PAGE_GRACE_MS = 5_000;
const EXTENSION_REGISTRATION_MIGRATION_TIMEOUT_MS = 15_000;
const EXTENSION_PAGE_RECOVERY_TIMEOUT_MS = 5_000;
const EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT_MS = 15_000;
const EXTENSION_REGISTRATION_PREFLIGHT_LAUNCH_GRACE_MS = 1_000;
const EXTENSION_REGISTRATION_PREFLIGHT_CLOSE_GRACE_MS = 3_000;
const CANCELLED_LAUNCH_REQUEST_TTL_MS = 10 * 60_000;
const MAX_CANCELLED_LAUNCH_REQUESTS = 2_048;

type BrowserCoreRuntimeInfo = {
  installed: boolean;
  licenseRequired?: boolean;
  licenseValid?: boolean;
  binaryPath: string;
  version: string;
  tier?: BrowserCoreTier;
};

type BinaryInfoReader = () => Promise<BrowserCoreRuntimeInfo>;

type SessionServiceOptions = {
  browserDataDir: string;
  readBinaryInfo: BinaryInfoReader;
  extensionService?: ExtensionService;
  readEnvironment?: (id: string) => Promise<BrowserEnvironment | undefined>;
  checkNetwork?: (profile: BrowserProfile) => Promise<NetworkCheckResult>;
  readSettings?: () => Promise<AppSettings>;
  // The cache-mutating browser-core operation in flight, if any. Read at call time: upstream's launch
  // calls ensureBinary itself, and an explicit update unfreezes CLOAKBROWSER_AUTO_UPDATE process-wide, so
  // a launch started inside that window can begin a second download into the cache being written.
  activeCacheOperation?: () => string | undefined;
  // Full backups and environment packages read or replace the same browser-data/extension trees a
  // launch consumes. The callback includes queued work because start* publishes that state
  // synchronously, closing the route-to-launch race before the async worker begins.
  activeDataOperation?: () => string | undefined;
  // The browser core's GeoLite2 cache. `geoip: true` makes upstream fetch ~70 MB on first use from
  // inside the launch, which behind a slow proxy outlasts the formal-launch budget; the download is
  // moved ahead of the browser process here so it is visible, cancellable, and not charged to it.
  geoipDatabase?: GeoipDatabaseInitializer;
  xray?: SessionXrayBridge;
};

type GeoipDatabaseInitializer = {
  ensure: (options: {
    signal?: AbortSignal;
    onProgress?: (receivedBytes: number) => void;
  }) => Promise<unknown>;
  isPresent: () => Promise<boolean>;
  /** The timezone and locale a `geoip: true` launch derives for an exit IP, read from the same database. */
  lookup?: (ip: string) => Promise<{ timezone: string; locale: string }>;
};

export type CloakBrowserModule = {
  launch: (options?: Parameters<typeof import("cloakbrowser")["launch"]>[0]) => Promise<Browser>;
  launchPersistentContext: (options: Parameters<typeof import("cloakbrowser")["launchPersistentContext"]>[0]) => Promise<BrowserContext>;
  launchContext: (options?: Parameters<typeof import("cloakbrowser")["launchContext"]>[0]) => Promise<BrowserContext>;
  // 0.7.1: reports the denial recorded for this launch without making a browser call. Optional so the
  // test doubles that only stand in for the launch functions stay valid.
  licenseDenial?: typeof import("cloakbrowser")["licenseDenial"];
  getDefaultStealthArgs: typeof import("cloakbrowser")["getDefaultStealthArgs"];
};

/** Reads the denial a launch recorded; 0.7.1 exposes this through cloakbrowser's `licenseDenial()`. */
type LicenseDenialReader = () => { message: string } | null | undefined;

export type ExtensionRegistrationPreflightLaunchOptions = {
  userDataDir: string;
  executablePath: string;
  args: string[];
  timeout: number;
  spawnOptions: {
    windowsHide: true;
    shell: false;
    stdio: ["ignore", "pipe", "pipe"];
  };
};

type BrowserPageCdpSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  detach?: () => Promise<void>;
};

export type ExtensionRegistrationWorker = {
  url: string;
  readRuntimeRevision: () => Promise<string>;
};

export type ExtensionRegistrationManagementInfo = {
  id: string;
  path?: string;
  enabled: boolean;
  mayDisable: boolean;
};

export type ExtensionRegistrationManagementPage = {
  inspect: (extensionId: string) => Promise<ExtensionRegistrationManagementInfo>;
  setEnabled: (extensionId: string, enabled: boolean) => Promise<void>;
  close: () => Promise<void>;
};

export type ExtensionRegistrationMigrationBrowser = {
  listWorkers: () => Promise<ExtensionRegistrationWorker[]>;
  openManagementPage: () => Promise<ExtensionRegistrationManagementPage>;
};

export type ExtensionPageRootFrame = {
  url: string;
  unreachableUrl?: string;
};

export type RegisteredExtensionPageTarget = {
  readRootFrame: (timeoutMs?: number) => Promise<ExtensionPageRootFrame>;
  reload: () => Promise<void>;
};

export type RegisteredExtensionPageRecoveryBrowser = Pick<
  ExtensionRegistrationMigrationBrowser,
  "listWorkers"
> & {
  listExtensionPages: () => Promise<RegisteredExtensionPageTarget[]>;
};

export type ExtensionPageRecoveryReport = {
  recovered: string[];
  warnings: string[];
};

type GotoOptions = {
  waitUntil?: "domcontentloaded";
  timeout?: number;
};

export class SessionService {
  private readonly sessions = new Map<string, RunningSession>();
  /** Browser generations whose close was attempted but never confirmed, including replaced records. */
  private readonly unconfirmedCloses = new Set<RunningSession>();
  /**
   * Stop can overtake a launch route while that route is awaiting its profile read. Keep the opaque
   * request identity so the delayed handler cannot create a browser after Stop already returned. The
   * bounded insertion-ordered map also covers a client-aborted launch that never reaches this process.
   */
  private readonly cancelledLaunchRequests = new Map<string, number>();
  private readonly lastStartedAtMs = new Map<string, number>();
  private readonly githubMirrorProbeService = new GithubMirrorProbeService();
  private stoppingAll = false;

  constructor(private readonly options: SessionServiceOptions) {}

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()].map(publicSession);
  }

  hasActiveSession(profileId: string): boolean {
    const status = this.sessions.get(profileId)?.status;
    return status === "running" || status === "launching" || status === "stopping";
  }

  // Deliberately not hasActiveSession: that answers "may this profile be launched", and a stop that ran
  // out of time must not block a relaunch for ever. This answers the different question the extension,
  // environment and browser-core services ask before they rm or rename something — "might a browser
  // process still have these files open" — for which an unconfirmed close has to count as yes.
  profileIdsHoldingRuntime(): Set<string> {
    const holding = new Set(
      [...this.sessions.values()]
        .filter((session) =>
          session.status === "running"
          || session.status === "launching"
          || session.status === "stopping")
        .map((session) => session.profileId),
    );
    for (const session of this.unconfirmedCloses) holding.add(session.profileId);
    return holding;
  }

  async preflight(profile: BrowserProfile): Promise<ProfilePreflightReport> {
    // A check must not swap the extension files a browser has open: it reports what the next launch loads.
    const runtimeInUse = this.profileIdsHoldingRuntime().has(profile.id);
    const resolved = await this.resolveRuntimeProfile(profile, {
      install: false,
      allowRuntimeReplacement: !runtimeInUse,
      keepExistingRuntime: runtimeInUse,
    });
    return preflightProfile(
      resolved.profile,
      await this.buildPreflightEnvironment(resolved.profile, resolved.extensionErrors, resolved.extensionWarnings),
    );
  }

  /**
   * Deletes the seed the wrapper wrote into a persistent profile's user data dir, which is the documented
   * way to rotate an identity: the next launch picks a new one. Cookies and login state are untouched.
   *
   * Refused while the profile has a session: the browser may still hold the file, and a launch that is
   * already reading it would race the delete. A missing directory or file is not an error — the profile
   * may never have started, and then the next launch simply writes the seed it would have written anyway.
   */
  async rotateIdentity(profile: BrowserProfile): Promise<{ deleted: boolean; dataDir: string; path: string }> {
    // profileIdsHoldingRuntime is the authority here, not hasActiveSession: a close that was never
    // confirmed leaves a process that may still hold the file, which is exactly what this delete races.
    if (this.profileIdsHoldingRuntime().has(profile.id)) {
      throw Object.assign(new Error("先停止运行中的会话，再重置该环境的身份。"), {
        status: 409,
        code: "ENVIRONMENT_SESSION_ACTIVE",
      });
    }
    const dataDir = this.profileDataDir(profile);
    const seedPath = path.join(dataDir, PERSISTENT_SEED_FILE);
    const existed = await fs.stat(seedPath).then(() => true, () => false);
    if (existed) {
      try {
        await fs.rm(seedPath, { force: true });
      } catch (error) {
        throw Object.assign(
          new Error(`删除身份种子文件失败：${errorMessage(error)}`),
          { status: 500, code: "IDENTITY_SEED_DELETE_FAILED" },
        );
      }
    }
    return { deleted: existed, dataDir, path: seedPath };
  }

  async launchProfile(profile: BrowserProfile, launchRequestId?: string): Promise<SessionSummary> {
    if (launchRequestId && this.isLaunchRequestCancelled(profile.id, launchRequestId)) {
      throw browserLaunchCancelledBeforeCreation();
    }
    this.assertCanLaunch();
    if (this.hasActiveSession(profile.id)) {
      throw Object.assign(new Error("该配置已经在运行"), { status: 409 });
    }

    // Register before resolving so a concurrent launch sees this environment as active and
    // cannot rm/rename an extension directory under this booting browser.
    const previousCloseUnconfirmed = this.hasUnconfirmedClose(profile.id);
    const session: RunningSession = {
      profileId: profile.id,
      status: "launching",
      startedAt: this.nextStartedAt(profile.id),
      events: [],
      launchInterruption: createLaunchInterruption(),
      // Carried over, not dropped: the record it replaces may be one whose close was never confirmed, and
      // that older process can still be holding these files. Dropping it here released the hold the
      // moment the user pressed Launch — and if this launch then failed, every destructive operation
      // would think the files were free.
      closeUnconfirmed: previousCloseUnconfirmed || undefined,
    };
    this.sessions.set(profile.id, session);
    pushSessionEvent(session, "info", "创建启动请求", profile.name);

    let formalLaunchStarted = false;
    try {
      // First of all: nothing may be installed, checked or started for an environment whose proxy was
      // taken away, because every later step would treat it as one without a proxy.
      assertProxyNotRemoved(profile.proxy);
      const resolved = await this.resolveRuntimeProfile(profile, {
        install: true,
        allowRuntimeReplacement: !previousCloseUnconfirmed,
      });
      const runtimeProfile = resolved.profile;
      this.assertExtensionsLaunchable(runtimeProfile, resolved.extensionRegistrations);
      if (
        previousCloseUnconfirmed
        && resolved.extensionRegistrations.some((registration) => registration.migrationRequired)
      ) {
        throw Object.assign(
          new Error("Pending extension registration migration cannot modify a profile while an older browser close is unconfirmed"),
          { status: 409, code: "EXTENSION_REGISTRATION_MIGRATION_CLOSE_UNCONFIRMED" },
        );
      }
      if (resolved.extensionWarnings.length > 0) {
        pushSessionEvent(
          session,
          "warn",
          "扩展启动警告",
          resolved.extensionWarnings.map((warning) => `${warning.name}: ${warning.detail}`).join("；"),
        );
      }
      this.assertCanLaunch();
      const binary = await this.options.readBinaryInfo();
      this.assertCanLaunch();
      if (binary.licenseRequired) throw Object.assign(new Error("CloakBrowser requires a license key. Configure one in browser core settings."), { status: 409, code: "BROWSER_CORE_LICENSE_REQUIRED" });
      if (binary.licenseValid === false) throw Object.assign(new Error("CloakBrowser license key is invalid or expired."), { status: 409, code: "BROWSER_CORE_LICENSE_INVALID" });
      if (!binary.installed) {
        throw Object.assign(new Error("CloakBrowser 内核未安装；请先在运行前检查或设置中安装浏览器内核。"), {
          status: 409,
          code: "BROWSER_CORE_MISSING",
        });
      }

      // A share-link node or a chained proxy is not something CloakBrowser can dial. The Xray engine
      // comes up first and the rest of the launch — the exit check included — sees a plain socks5
      // proxy on the loopback, so the check measures the very path the browser will use.
      let launchProfile = runtimeProfile;
      if (this.options.xray && await this.options.xray.isRequired(runtimeProfile)) {
        const engineStart = new AbortController();
        const removeListener = session.launchInterruption.onInterrupt(() => engineStart.abort());
        const handle = await this.options.xray.start(
          runtimeProfile,
          profile.id,
          (level, message, detail) => pushSessionEvent(session, level, message, detail),
          engineStart.signal,
        ).finally(removeListener);
        session.xrayHandle = handle;
        if (!this.isCurrentLaunching(session)) {
          await this.releaseSessionXray(session);
          return publicSession(session);
        }
        launchProfile = withLocalXrayProxy(runtimeProfile, handle.port);
      }

      const networkCheck = await this.checkNetworkBeforeLaunch(launchProfile);
      if (networkCheck) {
        pushSessionEvent(
          session,
          networkCheck.ok ? "info" : "warn",
          networkCheck.ok ? "出口检查完成" : "出口检查失败",
          formatNetworkCheckDetail(networkCheck),
        );
        if (!networkCheck.ok) throw proxyCheckLaunchError(networkCheck);
      }
      // Upstream would fetch this from inside launchPersistentContext/launch. Done here instead so a
      // slow first-use download is reported as itself and can be cancelled, rather than surfacing as a
      // generic browser-startup timeout that leaves the operator guessing.
      await this.prepareLaunchGeoip(launchProfile, session);
      // Network probing is another await boundary. A restore/import can be queued while it runs; recheck
      // at the final point before a browser process is created.
      this.assertCanLaunch();
      const userDataDir = this.profileDataDir(runtimeProfile);
      session.launch = buildSessionLaunchPlan(launchProfile, userDataDir);
      if (session.xrayHandle) session.launch.proxy = describeXrayLaunchProxy(session.xrayHandle);
      pushSessionEvent(session, "info", "启动计划已生成", `${session.launch.runtimeLauncher} -> ${session.launch.sdkLauncher}`);
      if (resolved.extensionRegistrations.some((registration) => registration.migrationRequired)) {
        if (!this.isCurrentLaunching(session)) return publicSession(session);
        // The proxied profile: this browser opens the environment's own data and must leave the same way.
        await this.preflightPendingExtensionRegistrations(
          launchProfile,
          session,
          binary,
          resolved.extensionRegistrations,
          networkCheck?.ip,
        );
        // A restore/import or shutdown can be queued while the isolated preflight owns the profile.
        // Recheck before the formal extension-enabled browser is created.
        this.assertCanLaunch();
      }
      if (!this.isCurrentLaunching(session)) return publicSession(session);

      formalLaunchStarted = true;
      const formalDeadline = Date.now() + Math.max(1, this.formalLaunchTimeoutMs());
      const runtimePromise = this.startRuntime(
        launchProfile,
        session,
        binary,
        resolved.extensionRegistrations,
      ).then((runtime) => this.publishRuntimeHandle(session, runtime));
      session.runtimePromise = runtimePromise;
      const runtime = await this.awaitFormalLaunchStage(
        session,
        runtimePromise,
        formalDeadline,
        "browser startup",
      );
      if (!runtime || !this.isCurrentLaunching(session)) return publicSession(session);
      const ready = await this.awaitFormalLaunchStage(
        session,
        runtime.ready,
        formalDeadline,
        "browser initialization",
      );
      if (!ready || !this.isCurrentLaunching(session)) return publicSession(session);
      if (session.runtimePromise === runtimePromise) delete session.runtimePromise;
      // Deliberately the raw read, not readPageUrl: this one is still inside the launch, so a licence denial
      // the wrapper surfaces here belongs in the catch below, where it becomes a 409 naming the core
      // settings. readPageUrl exists for the polled reads afterwards, which must not be able to throw.
      const pageUrl = runtime.pageUrl();
      session.status = "running";
      pushSessionEvent(session, "info", "CloakBrowser 已启动", pageUrl);
      if (ready.warning) {
        session.lastError = ready.warning;
        pushSessionEvent(session, "warn", "起始页加载失败", ready.warning);
      }

      return publicSession(session);
    } catch (error) {
      // Whatever else happens to this record, no browser will be launched through this engine.
      void this.releaseSessionXray(session);
      if (!this.isCurrentSession(session) || session.launchCancelled) return publicSession(session);
      if (session.status !== "launching") {
        // Registration-preflight ownership failures can mark the generation error/unconfirmed before
        // their primary launch error reaches this catch. A late handle may then close successfully; keep
        // that confirmation from rewriting the failed launch as a normal stopped session.
        if (session.status === "error") session.launchFailed = true;
        throw await licenseDenialError(error);
      }
      session.status = "error";
      session.launchFailed = true;
      session.lastError = (error as Error).message;
      pushSessionEvent(session, "error", "启动失败", session.lastError);
      recordSecondaryCleanupDiagnostics(session, error);
      session.launchInterruption.resolve();
      if (formalLaunchStarted) await this.cleanupFailedFormalLaunch(session, error);
      else {
        delete session.runtime;
        delete session.runtimePromise;
      }
      throw await licenseDenialError(error);
    }
  }

  async stopProfile(profileId: string, launchRequestId?: string): Promise<SessionSummary> {
    const session = this.sessions.get(profileId);
    if (launchRequestId) this.recordCancelledLaunchRequest(profileId, launchRequestId);
    if (!session) {
      return { profileId, status: "stopped", stoppedAt: new Date().toISOString() };
    }
    const olderCloseWork = Promise.all(
      [...this.unconfirmedCloses]
        .filter((candidate) => candidate !== session && candidate.profileId === profileId)
        .map((candidate) => this.closeUnconfirmedGeneration(candidate)),
    );
    if (session.runtimeCloseConfirmed) {
      this.markSessionStopped(profileId, "会话已停止", session);
      await olderCloseWork;
      this.reflectUnconfirmedClose(session);
      return publicSession(session);
    }

    session.status = "stopping";
    session.closingByPanel = true;
    session.launchCancelled = true;
    session.launchInterruption.resolve();
    pushSessionEvent(session, "info", "停止会话");
    try {
      const closing = this.closeSessionRuntime(session);
      const closed = await raceTimeout(closing, this.closeTimeoutMs());
      if (!closed) {
        // Honest about not knowing rather than optimistic: reporting "stopped" would claim a process exit
        // nobody observed.
        this.markCloseUnconfirmed(
          profileId,
          `停止超时（${Math.round(this.closeTimeoutMs() / 1000)} 秒）`,
          "停止超时",
          session,
        );
        // The close keeps running, and its late outcome is the only thing that can clear this without a
        // browser event. Resolving means there was nothing left to close — a launch that never produced a
        // runtime — or that the close finally landed; either way the files are free.
        void closing.then(
          () => this.markSessionStopped(profileId, "会话已停止", session),
          (error) => this.recordLateCloseFailure(profileId, error, session),
        );
        await olderCloseWork;
        this.reflectUnconfirmedClose(session);
        return publicSession(session);
      }
      this.markSessionStopped(profileId, "会话已停止", session);
      await olderCloseWork;
      this.reflectUnconfirmedClose(session);
      return publicSession(session);
    } catch (error) {
      // A close that threw is exactly as unconfirmed as one that ran out of time: the attempt failed, so
      // nothing observed the process exit and it may still hold its files. The diagnosis survives in the
      // event log even after a later close event clears the session.
      this.markCloseUnconfirmed(profileId, `停止失败：${(error as Error).message}`, "停止失败", session);
      await olderCloseWork;
      this.reflectUnconfirmedClose(session);
      return publicSession(session);
    }
  }

  private markCloseUnconfirmed(
    profileId: string,
    reason: string,
    event: string,
    expectedSession?: RunningSession,
  ): void {
    const session = this.sessions.get(profileId);
    // The browser's own close event can land inside the budget and confirm the stop already. Overwriting
    // that confirmation is permanent — no second event will ever arrive — so the session would hold every
    // file-touching service for the rest of the process.
    if (!session || (expectedSession && session !== expectedSession) || session.status === "stopped") return;
    if ((expectedSession ?? session).runtimeCloseConfirmed) {
      this.releaseGenerationRuntimeHold(expectedSession ?? session);
      if ((expectedSession ?? session).launchFailed) (expectedSession ?? session).status = "error";
      return;
    }
    session.status = "error";
    session.closeUnconfirmed = true;
    this.unconfirmedCloses.add(session);
    session.launchInterruption.resolve();
    delete session.closingByPanel;
    // A browser whose exit was never confirmed may still be alive, but the operator asked for it to
    // stop: without its engine it fails closed rather than keeps browsing through the node.
    void this.releaseSessionXray(expectedSession ?? session);
    const closeError = `${reason}：浏览器可能仍在运行。可再次点击停止，或手动结束该浏览器进程。`;
    if (!session.launchFailed) session.lastError = closeError;
    pushSessionEvent(session, "error", event, closeError);
  }

  private recordLateCloseFailure(profileId: string, error: unknown, expectedSession: RunningSession): void {
    if (this.sessions.get(profileId) !== expectedSession || !expectedSession.closeUnconfirmed) return;
    this.markCloseUnconfirmed(profileId, `停止失败：${(error as Error).message}`, "停止失败", expectedSession);
  }

  // Both awaits are inside the budget on purpose: a launch that never finishes leaves runtimePromise
  // pending, which wedged the stop before close() was even reached.
  private async closeSessionRuntime(session: RunningSession): Promise<void> {
    try {
      const preflight = session.registrationPreflightRuntime
        ?? (await session.registrationPreflightPromise?.catch(() => undefined));
      if (preflight) {
        await preflight.close();
        return;
      }
      const runtime = session.runtime ?? (await session.runtimePromise?.catch(() => undefined));
      // A stop that already timed out keeps retrying the same wedged close otherwise: `close` is the
      // idempotent wrapper, so a second Stop awaited the first attempt's still-pending promise and timed
      // out behind it, which is why "click Stop again" never worked and the process had to be killed.
      // After an unconfirmed stop, ask the handle for a fresh attempt.
      await (session.closeUnconfirmed ? runtime?.restartClose?.() ?? runtime?.close() : runtime?.close());
    } finally {
      // After the browser, never before: a browser that is still shutting down must not lose its
      // proxy mid-request, and a close that fails still leaves nothing worth proxying for.
      await this.releaseSessionXray(session);
    }
  }

  // Idempotent by construction: the handle is dropped before the stop is awaited, so the several
  // paths that end a session — a panel stop, the browser's own exit, a failed launch — can all call
  // this without stopping the engine twice or racing each other.
  private async releaseSessionXray(session: RunningSession): Promise<void> {
    const handle = session.xrayHandle;
    if (!handle) return;
    delete session.xrayHandle;
    try {
      await handle.stop();
      pushSessionEvent(session, "info", "Xray 引擎已停止", `socks5://127.0.0.1:${handle.port}`);
    } catch (error) {
      pushSessionEvent(session, "warn", "Xray 引擎停止失败", errorMessage(error));
    }
  }

  // A seam, not a setting: the tests already override startRuntime this way, and a real knob for how
  // long to wait on a wedged browser is not something to ask an operator about.
  protected closeTimeoutMs(): number {
    return SESSION_CLOSE_TIMEOUT_MS;
  }

  protected lastPageGraceMs(): number {
    return SESSION_LAST_PAGE_GRACE_MS;
  }

  protected formalLaunchTimeoutMs(): number {
    return SESSION_FORMAL_LAUNCH_TIMEOUT_MS;
  }

  private isCurrentSession(session: RunningSession): boolean {
    return this.sessions.get(session.profileId) === session;
  }

  private isCurrentLaunching(session: RunningSession): boolean {
    return this.isCurrentSession(session) && session.status === "launching";
  }

  protected assertGenerationMaySpawn(session: object): void {
    const generation = session as RunningSession;
    this.assertCanLaunch();
    if (!this.isCurrentLaunching(generation)) {
      throw browserLaunchCancelledBeforeCreation();
    }
  }

  private recordCancelledLaunchRequest(profileId: string, launchRequestId: string): void {
    this.pruneCancelledLaunchRequests();
    const key = launchRequestCancellationKey(profileId, launchRequestId);
    this.cancelledLaunchRequests.delete(key);
    this.cancelledLaunchRequests.set(key, performance.now() + CANCELLED_LAUNCH_REQUEST_TTL_MS);
    while (this.cancelledLaunchRequests.size > MAX_CANCELLED_LAUNCH_REQUESTS) {
      const oldest = this.cancelledLaunchRequests.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cancelledLaunchRequests.delete(oldest);
    }
  }

  private isLaunchRequestCancelled(profileId: string, launchRequestId: string): boolean {
    this.pruneCancelledLaunchRequests();
    return this.cancelledLaunchRequests.has(launchRequestCancellationKey(profileId, launchRequestId));
  }

  private pruneCancelledLaunchRequests(): void {
    const now = performance.now();
    for (const [key, expiresAt] of this.cancelledLaunchRequests) {
      if (expiresAt <= now) this.cancelledLaunchRequests.delete(key);
    }
  }

  private nextStartedAt(profileId: string): string {
    const wallClockMs = Date.now();
    const previousMs = this.lastStartedAtMs.get(profileId);
    const nextMs = previousMs === undefined ? wallClockMs : Math.max(wallClockMs, previousMs + 1);
    this.lastStartedAtMs.set(profileId, nextMs);
    return new Date(nextMs).toISOString();
  }

  private publishRuntimeHandle(session: RunningSession, runtime: RuntimeHandle): RuntimeHandle {
    const published: RuntimeHandle = {
      ...runtime,
      // Shared so the panel stop, the browser's own exit and a failed-launch cleanup never close twice; an
      // explicit retry after a timed-out stop is the one caller that needs `restartClose`.
      close: idempotentAsync(runtime.close),
    };
    if (this.isCurrentSession(session) && (session.status === "launching" || session.status === "stopping")) {
      session.runtime = published;
    }
    return published;
  }

  private async awaitFormalLaunchStage<Result>(
    session: RunningSession,
    work: Promise<Result>,
    deadline: number,
    operation: string,
  ): Promise<Result | undefined> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw formalLaunchTimeoutError(operation);
    const settled = work.then(
      (value) => ({ kind: "fulfilled" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      settled,
      session.launchInterruption.promise.then(() => ({ kind: "interrupted" as const })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.kind === "fulfilled") return outcome.value;
    if (outcome.kind === "rejected") throw outcome.error;
    if (outcome.kind === "interrupted") return undefined;
    throw formalLaunchTimeoutError(operation);
  }

  private async cleanupFailedFormalLaunch(session: RunningSession, error: unknown): Promise<void> {
    const runtime = session.runtime;
    if (runtime) {
      await this.closeFailedRuntimeHandle(session, runtime);
      return;
    }

    const runtimePromise = session.runtimePromise;
    if (!runtimePromise) return;
    if ((error as { code?: string }).code !== "BROWSER_LAUNCH_TIMEOUT") {
      delete session.runtimePromise;
      return;
    }

    this.retainGenerationRuntimeHold(
      session,
      "Formal browser startup timed out before a runtime handle was available",
    );
    void runtimePromise.then(
      (lateRuntime) => this.closeFailedRuntimeHandle(session, lateRuntime),
      () => this.releaseGenerationRuntimeHold(session),
    );
  }

  private async closeFailedRuntimeHandle(session: RunningSession, runtime: RuntimeHandle): Promise<void> {
    if (session.status === "stopped") {
      this.releaseGenerationRuntimeHold(session);
      return;
    }
    this.retainGenerationRuntimeHold(session, "Formal browser cleanup is awaiting confirmed process exit");
    const closing = runtime.close();
    try {
      const closed = await raceTimeout(closing, this.closeTimeoutMs());
      if (closed) {
        this.releaseGenerationRuntimeHold(session);
        if (session.runtime === runtime) delete session.runtime;
        return;
      }
      if (session.runtimeCloseConfirmed) {
        this.releaseGenerationRuntimeHold(session);
        if (session.runtime === runtime) delete session.runtime;
        return;
      }
      this.retainGenerationRuntimeHold(
        session,
        `Formal browser cleanup timed out after ${Math.round(this.closeTimeoutMs() / 1000)} seconds`,
      );
      void closing.then(
        () => this.releaseGenerationRuntimeHold(session),
        (lateError) => this.recordFailedLaunchCleanupFailure(session, lateError),
      );
    } catch (closeError) {
      if (session.runtimeCloseConfirmed) {
        this.releaseGenerationRuntimeHold(session);
        if (session.runtime === runtime) delete session.runtime;
        return;
      }
      this.retainGenerationRuntimeHold(
        session,
        `Formal browser cleanup failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
      );
    }
  }

  private retainGenerationRuntimeHold(session: RunningSession, detail: string): void {
    if (session.runtimeCloseConfirmed) {
      this.releaseGenerationRuntimeHold(session);
      return;
    }
    const newlyHeld = !this.unconfirmedCloses.has(session);
    session.closeUnconfirmed = true;
    this.unconfirmedCloses.add(session);
    const current = this.sessions.get(session.profileId);
    if (current) this.reflectUnconfirmedClose(current);
    if (newlyHeld && current === session) pushSessionEvent(session, "warn", "启动清理未确认", detail);
  }

  private releaseGenerationRuntimeHold(session: RunningSession): void {
    this.unconfirmedCloses.delete(session);
    delete session.closeUnconfirmed;
    const current = this.sessions.get(session.profileId);
    if (current) this.reflectUnconfirmedClose(current);
  }

  private recordFailedLaunchCleanupFailure(session: RunningSession, error: unknown): void {
    this.retainGenerationRuntimeHold(
      session,
      `Formal browser cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    const currentProfileIds = new Set(this.sessions.keys());
    const orphanUnconfirmed = [...this.unconfirmedCloses]
      .filter((session) => !currentProfileIds.has(session.profileId));
    await Promise.all([
      ...[...this.sessions.keys()].map((profileId) => this.stopProfile(profileId)),
      ...orphanUnconfirmed.map((session) => this.closeUnconfirmedGeneration(session)),
    ]);
  }

  private async closeUnconfirmedGeneration(session: RunningSession): Promise<void> {
    if (session.runtimeCloseConfirmed) {
      this.releaseGenerationRuntimeHold(session);
      return;
    }
    const closing = this.closeSessionRuntime(session);
    try {
      const closed = await raceTimeout(closing, this.closeTimeoutMs());
      if (closed || session.runtimeCloseConfirmed) this.releaseGenerationRuntimeHold(session);
      else {
        this.retainGenerationRuntimeHold(session, "Shutdown could not confirm an older browser generation exit");
        void closing.then(
          () => this.releaseGenerationRuntimeHold(session),
          (lateError) => this.retainGenerationRuntimeHold(
            session,
            `Shutdown retry remained unconfirmed: ${errorMessage(lateError)}`,
          ),
        );
      }
    } catch (error) {
      if (session.runtimeCloseConfirmed) this.releaseGenerationRuntimeHold(session);
      else this.retainGenerationRuntimeHold(session, `Shutdown retry failed: ${errorMessage(error)}`);
    }
  }

  private assertCanLaunch(): void {
    if (this.stoppingAll) {
      throw Object.assign(new Error("CBPanel 正在关闭运行环境，暂不能启动新会话。"), { status: 409 });
    }
    // The mirror image of the cache guards: those refuse to delete a build a browser may be using, and
    // this refuses to start a browser while a build is being written. Called again after each await in
    // launchProfile, so an operation that begins mid-launch is caught before the runtime is created.
    const operation = this.options.activeCacheOperation?.();
    if (operation) {
      throw Object.assign(new Error(`浏览器内核正在${coreOperationText(operation)}，请等它完成后再启动会话。`), {
        status: 409,
        code: "BROWSER_CORE_OPERATION_IN_PROGRESS",
      });
    }
    const dataOperation = this.options.activeDataOperation?.();
    if (dataOperation) {
      throw Object.assign(new Error(`环境数据正在${dataOperation}，请等它完成后再启动会话。`), {
        status: 409,
        code: "ENVIRONMENT_DATA_OPERATION_IN_PROGRESS",
      });
    }
  }

  private async buildPreflightEnvironment(
    profile: BrowserProfile,
    extensionErrors: ProfilePreflightEnvironment["extensionErrors"] = [],
    extensionWarnings: ProfilePreflightEnvironment["extensionWarnings"] = [],
  ): Promise<ProfilePreflightEnvironment> {
    const userDataDir = this.profileDataDir(profile);
    const binary = await this.options.readBinaryInfo();
    // Extension existence is no longer probed here: directories come from the extension service, which
    // has already checked them on the way into the launch, and its failures arrive as extensionErrors.
    const [userDataDirProbe, fontCheck] = await Promise.all([
      profile.mode === "persistent" ? probeWritableDirectory(userDataDir) : Promise.resolve(undefined),
      checkRequiredFonts(effectiveFontPersona(profile.fingerprint.platform)),
    ]);
    const environment = await this.options.readEnvironment?.(profile.id);
    const xrayEngine = this.options.xray && await this.options.xray.isRequired(profile)
      ? await this.options.xray.preflight(profile)
      : undefined;

    return {
      checkedAt: new Date().toISOString(),
      userDataDir,
      binaryInstalled: binary.installed,
      licenseRequired: binary.licenseRequired,
      licenseValid: binary.licenseValid,
      binaryPath: binary.binaryPath,
      binaryDetail: binary.installed ? undefined : "CloakBrowser 内核未安装。",
      // Gates the 156+ fingerprint flags; an unknown version leaves them ungated rather than wrongly flagged.
      browserVersion: binary.installed ? binary.version : undefined,
      // The documented version floors differ per platform (the search-engine flag is lower on Linux).
      hostPlatform: hostRuntimePlatform(),
      fontCheck,
      userDataDirWritable: userDataDirProbe?.ok,
      userDataDirDetail: userDataDirProbe?.detail,
      userDataDirExists: userDataDirProbe?.existed,
      extensionErrors,
      extensionWarnings,
      networkCheck: environment?.lastNetworkCheck,
      xrayEngine,
    };
  }

  private async checkNetworkBeforeLaunch(profile: BrowserProfile): Promise<NetworkCheckResult | undefined> {
    if (!profile.proxy.enabled || !this.options.checkNetwork) return undefined;
    try {
      return await this.options.checkNetwork(profile);
    } catch (error) {
      return {
        checkedAt: new Date().toISOString(),
        ok: false,
        source: "environment-check",
        error: (error as Error).message,
      };
    }
  }

  /**
   * Fetches the GeoLite2 database before a `geoip: true` launch creates a browser process.
   *
   * Upstream's launch fetches it internally, so a first-use download on a slow proxy ran inside the
   * formal-launch budget and failed the launch with a browser-startup timeout. The transfer belongs to
   * the launch lifecycle, not to the SDK call: Stop aborts this wait (the download itself is shared and
   * keeps running for the next attempt), and progress lands in the session log so the operator can see
   * a 70 MB fetch instead of an unexplained stall.
   */
  private async prepareLaunchGeoip(profile: BrowserProfile, session: RunningSession): Promise<void> {
    const provider = this.options.geoipDatabase;
    if (!provider || !profile.runtime.geoip) return;
    if (await provider.isPresent()) return;

    pushSessionEvent(session, "info", "下载 GeoIP 数据库", "首次使用 geoip 启动需要约 70MB 地理数据库");
    await this.applyGithubMirrorFetch();
    const controller = new AbortController();
    const removeListener = session.launchInterruption.onInterrupt(() => controller.abort());
    let lastReportedMb = 0;
    try {
      const result = await provider.ensure({
        signal: controller.signal,
        onProgress: (receivedBytes) => {
          const mb = Math.floor(receivedBytes / (1024 * 1024));
          if (mb <= lastReportedMb) return;
          lastReportedMb = mb;
          pushSessionEvent(session, "info", "下载 GeoIP 数据库", `已接收 ${mb} MB`);
        },
      }) as { downloaded?: boolean } | undefined;
      pushSessionEvent(
        session,
        "info",
        "GeoIP 数据库就绪",
        result && typeof result === "object" && result.downloaded === false ? "使用已缓存的数据库" : undefined,
      );
    } catch (error) {
      if (session.launchInterruption.interrupted) throw browserLaunchCancelledBeforeCreation();
      throw Object.assign(
        new Error(`GeoIP 数据库准备失败，启动已中止：${errorMessage(error)}`),
        { status: 502, code: "GEOIP_PREPARATION_FAILED", cause: error },
      );
    } finally {
      removeListener();
    }
  }

  private async resolveRuntimeProfile(
    profile: BrowserProfile,
    options: { install: boolean; allowRuntimeReplacement?: boolean; keepExistingRuntime?: boolean },
  ): Promise<{
    profile: BrowserProfile;
    extensionErrors: Array<{ name: string; detail: string }>;
    extensionWarnings: Array<{ name: string; detail: string }>;
    extensionRegistrations: ExtensionLaunchRegistration[];
  }> {
    if (!this.options.extensionService) {
      return { profile: this.withAbsoluteExtensionPaths(profile), extensionErrors: [], extensionWarnings: [], extensionRegistrations: [] };
    }
    const environment = await this.options.extensionService.resolveEnvironment(profile.id);
    if (environment.environment.extensionIds.length === 0) {
      return { profile: this.withAbsoluteExtensionPaths(profile), extensionErrors: [], extensionWarnings: [], extensionRegistrations: [] };
    }

    try {
      const ensured = await this.options.extensionService.ensureExtensionsInstalled(profile.id, {
        allowRuntimeReplacement: options.allowRuntimeReplacement,
        keepExistingRuntime: options.keepExistingRuntime,
      });
      return {
        profile: {
          ...profile,
          runtime: {
            ...profile.runtime,
            extensionPaths: ensured.paths.map((extensionPath) => path.resolve(extensionPath)),
          },
        },
        extensionErrors: [],
        extensionWarnings: ensured.warnings.map((warning) => ({ name: warning.name, detail: warning.reason })),
        extensionRegistrations: ensured.registrations ?? [],
      };
    } catch (error) {
      if (options.install) throw error;
      return {
        profile: {
          ...profile,
          runtime: {
            ...profile.runtime,
            extensionPaths: [],
          },
        },
        extensionErrors: [{ name: "Extension", detail: (error as Error).message }],
        extensionWarnings: [],
        extensionRegistrations: [],
      };
    }
  }

  /**
   * The profile's extension directories come from the binding table alone. A profile may still carry
   * paths from an older build, and those would otherwise ride along beside the resolved ones, so the
   * launch always starts from the service's answer instead of merging.
   *
   * A launch that cannot carry extensions is refused, not started without them.
   *
   * Chromium 156 loads unpacked directories only through the `--disable-extensions-except` allow-list,
   * and only a persistent profile has the real user data dir that registration lives in — the ephemeral
   * launcher (`launchContext`) was measured to leave both the service worker and the content scripts
   * unloaded even with the switches on the command line. A profile can also still carry manual paths
   * from an older build after it was switched to ephemeral, so the UI's binding guard is not enough.
   *
   * This also covers the registration-migration path: an ephemeral profile with a pending or current
   * registration never reaches the launcher, so there is no migration to perform.
   */
  private assertExtensionsLaunchable(
    profile: BrowserProfile,
    registrations: ExtensionLaunchRegistration[],
  ): void {
    if (profile.mode === "persistent") return;
    // Registration is the only source of extension directories; the profile stores none.
    if (registrations.length === 0 && profile.runtime.extensionPaths.length === 0) return;
    throw Object.assign(
      new Error("扩展需要真实用户数据目录；临时模式不会加载扩展。请把环境改为持久模式，或解除扩展绑定。"),
      { status: 409, code: "EXTENSION_EPHEMERAL_UNSUPPORTED" },
    );
  }

  private profileDataDir(profile: BrowserProfile): string {
    return path.join(this.options.browserDataDir, profile.id);
  }

  /**
   * Chromium resolves a relative `--load-extension` value against its own working directory, not the
   * panel's, so every directory that reaches the launch switches is made absolute here. The list is
   * always produced by the extension service, but a stored directory can still be relative when a
   * backup or package was written on another host.
   */
  private withAbsoluteExtensionPaths(profile: BrowserProfile): BrowserProfile {
    if (profile.runtime.extensionPaths.length === 0) return profile;
    return {
      ...profile,
      runtime: {
        ...profile.runtime,
        extensionPaths: profile.runtime.extensionPaths.map((extensionPath) => path.resolve(extensionPath)),
      },
    };
  }

  // Protected, not private: watchExternalClose routes the browser's own exit through here, and the tests
  // stand in for that event the same way they stand in for startRuntime.
  protected markSessionStopped(
    profileId: string,
    detail: string,
    expectedSession?: RunningSession,
  ): void {
    const session = this.sessions.get(profileId);
    const closedSession = expectedSession ?? session;
    if (closedSession) {
      closedSession.runtimeCloseConfirmed = true;
      closedSession.launchCancelled = true;
      closedSession.launchInterruption.resolve();
      this.unconfirmedCloses.delete(closedSession);
      // The browser is gone — by the panel's hand or its own — so its engine goes with it.
      void this.releaseSessionXray(closedSession);
    }
    // A timed-out close and the old browser's disconnect event may settle after the user has relaunched
    // the same profile. Those callbacks belong to the replaced record and must never stop the new one.
    if (expectedSession && session !== expectedSession) {
      if (session) this.reflectUnconfirmedClose(session);
      return;
    }
    // A stop that ran out of time is the one error worth overwriting: it recorded that the close was
    // never confirmed, so a disconnect arriving later *is* that confirmation. Without this exception the
    // session would keep every file-touching service blocked until the panel restarted.
    if (!session || session.status === "stopped") return;
    if (session.launchFailed) {
      session.status = "error";
      session.stoppedAt = new Date().toISOString();
      delete session.runtime;
      delete session.runtimePromise;
      delete session.registrationPreflightRuntime;
      delete session.registrationPreflightPromise;
      delete session.closingByPanel;
      this.reflectUnconfirmedClose(session);
      pushSessionEvent(session, "info", detail);
      return;
    }
    if (session.status === "error" && !session.closeUnconfirmed) return;
    session.status = "stopped";
    session.stoppedAt = new Date().toISOString();
    delete session.runtime;
    delete session.runtimePromise;
    delete session.registrationPreflightRuntime;
    delete session.registrationPreflightPromise;
    delete session.lastError;
    delete session.closingByPanel;
    this.reflectUnconfirmedClose(session);
    pushSessionEvent(session, "info", detail);
    this.sessions.set(profileId, session);
  }

  private hasUnconfirmedClose(profileId: string): boolean {
    for (const session of this.unconfirmedCloses) {
      if (session.profileId === profileId) return true;
    }
    return false;
  }

  private reflectUnconfirmedClose(session: RunningSession): void {
    if (this.hasUnconfirmedClose(session.profileId)) session.closeUnconfirmed = true;
    else delete session.closeUnconfirmed;
  }

  private watchExternalClose(
    session: RunningSession,
    target: object,
    eventName: string,
    licenseDenial?: LicenseDenialReader,
  ): void {
    const source = target as {
      once?: (event: string, handler: () => void) => void;
      on?: (event: string, handler: () => void) => void;
    };
    const onClosed = () => {
      // Read the denial before the close is recorded: markSessionStopped clears lastError for a normal
      // exit. Only a record that was still live gets the report, so a duplicate close from a replaced or
      // already stopped generation cannot add an error after the fact.
      const live = this.sessions.get(session.profileId) === session && session.status !== "stopped";
      const denial = licenseDenialMessage(licenseDenial);
      this.markSessionStopped(
        session.profileId,
        session.closingByPanel ? "会话已停止" : "浏览器窗口已关闭",
        session,
      );
      if (denial && live) {
        session.lastError = denial;
        pushSessionEvent(session, "error", "许可证拒绝，浏览器已退出", denial);
      }
    };
    if (typeof source.once === "function") {
      source.once(eventName, onClosed);
      return;
    }
    if (typeof source.on === "function") source.on(eventName, onClosed);
  }

  /** Ends a session whose browser is still running after the user closed its last window. */
  private async stopWindowlessSession(session: RunningSession): Promise<void> {
    if (!this.isCurrentSession(session) || session.status !== "running") return;
    pushSessionEvent(session, "info", "浏览器窗口已关闭", "最后一个窗口关闭后浏览器仍在后台运行，正在结束会话");
    await this.stopProfile(session.profileId);
  }

  protected registrationPreflightTimeoutMs(): number {
    return EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT_MS;
  }

  protected registrationPreflightLaunchGraceMs(): number {
    return EXTENSION_REGISTRATION_PREFLIGHT_LAUNCH_GRACE_MS;
  }

  protected async launchRegistrationPreflightProcess(
    options: ExtensionRegistrationPreflightLaunchOptions,
    assertMaySpawn: () => void = () => undefined,
  ): Promise<ExtensionRegistrationPreflightProcess> {
    await assertRegistrationPreflightBinary(options.executablePath);
    const activePortPath = await prepareExtensionRegistrationPreflightUserDataDir(options.userDataDir);
    assertMaySpawn();
    const child = spawn(options.executablePath, options.args, options.spawnOptions);
    return rawCdpRegistrationPreflightProcess(child, activePortPath, options.timeout);
  }

  protected async preflightPendingExtensionRegistrations(
    profile: BrowserProfile,
    session: RunningSession,
    binary: BrowserCoreRuntimeInfo,
    registrations: ExtensionLaunchRegistration[],
    exitIp?: string,
  ): Promise<void> {
    const pending = registrations.filter((registration) => registration.migrationRequired);
    if (pending.length === 0) return;
    if (!this.isCurrentLaunching(session)) return;
    const timeoutMs = this.registrationPreflightTimeoutMs();
    const userDataDir = this.profileDataDir(profile);
    const options = buildExtensionRegistrationPreflightLaunchOptions(
      userDataDir,
      binary.binaryPath,
      timeoutMs,
      {
        launchOptions: await this.withLaunchGeo(
          buildLaunchPreview(profile, userDataDir, browserVersionLaunchHints(binary.version)).options,
          session,
          exitIp,
        ),
        wrapperArgs: (await this.loadBrowserModule()).getDefaultStealthArgs(),
        storedSeed: await readPersistentSeed(userDataDir),
      },
    );
    pushSessionEvent(session, "info", "准备扩展注册迁移", `${pending.length} extension(s)`);
    if (!this.isCurrentLaunching(session)) return;
    const launchWork = this.launchRegistrationPreflightProcess(
      options,
      () => this.assertGenerationMaySpawn(session),
    );
    const preflightPromise = launchWork;
    session.registrationPreflightPromise = preflightPromise;
    let preflight: RegistrationPreflightRuntimeHandle;
    try {
      preflight = await boundedRegistrationPreflightOperation(
        preflightPromise,
        timeoutMs + this.registrationPreflightLaunchGraceMs(),
        "launch",
      );
    } catch (error) {
      if (
        (error as { code?: string }).code !== "EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT"
        && session.registrationPreflightPromise === preflightPromise
      ) {
        delete session.registrationPreflightPromise;
      }
      if ((error as { code?: string }).code === "EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT") {
        this.retainGenerationRuntimeHold(
          session,
          "Extension registration preflight launch timed out before browser ownership could be confirmed",
        );
        void preflightPromise.then(
          async (latePreflight) => {
            const lateClose = Promise.resolve().then(() => latePreflight.close());
            try {
              await boundedRegistrationPreflightOperation(lateClose, timeoutMs, "late close");
              setImmediate(() => this.markSessionStopped(
                profile.id,
                "Extension registration preflight has stopped",
                session,
              ));
            } catch (lateError) {
              const detail = `Extension registration preflight close was not confirmed: ${errorMessage(lateError)}`;
              this.retainGenerationRuntimeHold(session, detail);
              pushSessionEvent(session, "error", "Extension registration preflight close failed", detail);
              void lateClose.then(
                () => this.markSessionStopped(
                  profile.id,
                  "Extension registration preflight has stopped",
                  session,
                ),
                (settledError) => this.retainGenerationRuntimeHold(
                  session,
                  `Extension registration preflight close remained unconfirmed: ${errorMessage(settledError)}`,
                ),
              );
            }
          },
          () => {
            setImmediate(() => this.markSessionStopped(
              profile.id,
              "Extension registration preflight did not start",
              session,
            ));
          },
        );
      }
      throw error;
    }
    if (session.registrationPreflightPromise === preflightPromise) {
      delete session.registrationPreflightPromise;
    }
    session.registrationPreflightRuntime = preflight;

    let migrationCommandsCompleted = false;
    let migrationCommandError: unknown;
    try {
      if (session.status !== "launching") return;
      await boundedRegistrationPreflightOperation(
        preflight.clearServiceWorkers(
          pending.map((registration) => `chrome-extension://${registration.browserExtensionId}`),
        ),
        timeoutMs,
        "service-worker registration clear",
      );
      if (session.status !== "launching") return;
      await boundedRegistrationPreflightOperation(
        preflight.loadUnpackedExtensions(pending),
        timeoutMs,
        "unpacked extension registration",
      );
      migrationCommandsCompleted = session.status === "launching";
    } catch (error) {
      migrationCommandError = error;
      throw error;
    } finally {
      // Successful clear/load work needs Chromium's own graceful shutdown so its extension registration
      // database and ScriptCache changes are durably flushed. close() is deliberately a different path:
      // it is cancellation/cleanup and may kill the child, which proves the profile is free but never
      // proves the registration write reached disk.
      const finishing = migrationCommandsCompleted && session.status === "launching";
      const shutdownWork = finishing ? preflight.finish() : preflight.close();
      try {
        await boundedRegistrationPreflightOperation(
          shutdownWork,
          finishing ? registrationPreflightFinishBudgetMs(timeoutMs) : timeoutMs,
          finishing ? "graceful finish" : "close",
        );
        if (session.registrationPreflightRuntime === preflight) {
          delete session.registrationPreflightRuntime;
        }
        if (session.closeUnconfirmed && session.status !== "launching") {
          this.markSessionStopped(profile.id, "Extension registration preflight has stopped", session);
        }
      } catch (error) {
        // A failed graceful finish must still terminate the maintenance browser, but a confirmed forced
        // exit is cleanup only: it blocks the formal launch while releasing the profile hold. Retain an
        // unconfirmed generation only when even that cancellation cannot confirm process exit.
        const cleanupWork = finishing ? preflight.close() : shutdownWork;
        const primaryPreflightError = migrationCommandError ?? (finishing ? error : undefined);
        try {
          await boundedRegistrationPreflightOperation(
            cleanupWork,
            registrationPreflightCleanupBudgetMs(timeoutMs),
            "forced cleanup",
          );
          if (session.registrationPreflightRuntime === preflight) {
            delete session.registrationPreflightRuntime;
          }
          if (session.closeUnconfirmed && session.status !== "launching") {
            this.markSessionStopped(profile.id, "Extension registration preflight has stopped", session);
          }
        } catch (cleanupError) {
          const cleanupDetail = `Extension registration preflight close was not confirmed: ${errorMessage(cleanupError)}`;
          if (primaryPreflightError !== undefined) {
            this.retainGenerationRuntimeHold(session, cleanupDetail);
            pushSessionEvent(session, "error", "Extension registration preflight close failed", cleanupDetail);
            void cleanupWork.then(
              () => {
                session.runtimeCloseConfirmed = true;
                this.releaseGenerationRuntimeHold(session);
                if (session.launchFailed) {
                  this.markSessionStopped(
                    profile.id,
                    "Extension registration preflight has stopped",
                    session,
                  );
                }
              },
              (lateError) => this.retainGenerationRuntimeHold(
                session,
                `Extension registration preflight close remained unconfirmed: ${errorMessage(lateError)}`,
              ),
            );
          } else {
            this.markCloseUnconfirmed(
              profile.id,
              cleanupDetail,
              "Extension registration preflight close failed",
              session,
            );
            void cleanupWork.then(
              () => this.markSessionStopped(profile.id, "Extension registration preflight has stopped", session),
              (lateError) => this.recordLateCloseFailure(profile.id, lateError, session),
            );
          }
        }
        if (migrationCommandError === undefined) throw error;
      }
    }
    if (!migrationCommandsCompleted || session.status !== "launching") return;
    pushSessionEvent(session, "info", "扩展注册预迁移完成");
  }

  /**
   * Fills in the timezone and locale the wrapper derives from the proxy's exit IP inside a `geoip: true`
   * launch, for the browser that runs before that launch. Without them its extension workers would report
   * the host's own through the environment's proxy. An environment without a proxy has no checked exit
   * IP and keeps the host's values, which belong to the address it leaves from.
   */
  private async withLaunchGeo(
    options: LaunchPreview["options"],
    session: RunningSession,
    exitIp: string | undefined,
  ): Promise<LaunchPreview["options"]> {
    const lookup = this.options.geoipDatabase?.lookup;
    if (!options.geoip || !lookup || !exitIp) return options;
    const explicit = explicitLaunchGeo(options);
    if (explicit.timezone && explicit.locale) return { ...options, ...explicit };
    try {
      return { ...options, ...await lookup(exitIp), ...explicit };
    } catch (error) {
      // Not a launch failure of its own: the wrapper resolves this again and refuses the launch if it must.
      pushSessionEvent(session, "warn", "扩展注册迁移未取得 GeoIP 时区与语言", errorMessage(error));
      return { ...options, ...explicit };
    }
  }

  protected async startRuntime(
    profile: BrowserProfile,
    session: RunningSession,
    binary: BrowserCoreRuntimeInfo,
    registrations: ExtensionLaunchRegistration[] = [],
  ): Promise<RuntimeHandle> {
    return this.startPlaywrightContextRuntime(profile, session, binary, registrations);
  }

  /** A seam for tests: the launcher path runs against a fake context without a Chromium binary. */
  protected async loadBrowserModule(): Promise<CloakBrowserModule> {
    return await loadCloakBrowser();
  }

  private async startPlaywrightContextRuntime(
    profile: BrowserProfile,
    session: RunningSession,
    binary: BrowserCoreRuntimeInfo,
    registrations: ExtensionLaunchRegistration[],
  ): Promise<RuntimeHandle> {
    await this.applyGithubMirrorFetch();
    const runtime = await this.loadBrowserModule();
    const preview = buildLaunchPreview(profile, this.profileDataDir(profile), browserVersionLaunchHints(binary.version));
    pushSessionEvent(session, "info", "调用 Playwright Context 启动器", preview.launcher);
    this.assertGenerationMaySpawn(session);
    const context =
      preview.launcher === "launchPersistentContext"
        ? await runtime.launchPersistentContext(
            preview.options as unknown as Parameters<CloakBrowserModule["launchPersistentContext"]>[0],
          )
        : await runtime.launchContext(preview.options as unknown as Parameters<CloakBrowserModule["launchContext"]>[0]);

    if (!context) throw new Error("CloakBrowser 未返回 BrowserContext");
    const exit = browserExitEvent(context, profile.mode);
    this.watchExternalClose(session, exit.target, exit.event, () => runtime.licenseDenial?.(context));
    let page: ReturnType<BrowserContext["pages"]>[number] | undefined;
    // Everything that can fail once the browser runs belongs in here: the handle below is what a failed
    // launch closes the browser with.
    const ready = (async (): Promise<RuntimeReady> => {
      const identity = await launchedIdentity(profile, this.profileDataDir(profile));
      await applyPlaywrightInitScripts(context, profile, identity);
      const registrationBrowser = playwrightRegistrationMigrationBrowser(context);
      await this.migrateExtensionRegistrations(
        registrationBrowser,
        registrations,
      );
      if (profile.mode === "persistent" && registrations.length > 0) {
        recordExtensionPageRecovery(
          session,
          await recoverRegisteredExtensionPages(
            registrationBrowser,
            registrations,
            EXTENSION_PAGE_RECOVERY_TIMEOUT_MS,
          ),
        );
      }
      page = await getOrCreatePlaywrightPage(context);
      if (profile.startUrl.trim()) pushSessionEvent(session, "info", "打开起始页", profile.startUrl.trim());
      const warning = await gotoStartUrl(page, profile.startUrl.trim());
      return { warning };
    })();
    ready.catch(() => undefined);
    // Another DevTools client may close every page and open the next one whenever it likes, so a profile
    // that opens a debugging port keeps its browser until someone stops it.
    if (!exposesRemoteDebugging(profile)) {
      void ready.then(() => watchLastPageClosed(context, {
        graceMs: this.lastPageGraceMs(),
        onEmpty: () => void this.stopWindowlessSession(session),
      })).catch(() => undefined);
    }

    return {
      ...contextCloseAttempts(context),
      pageUrl: () => page?.url(),
      ready,
    };
  }

  protected async migrateExtensionRegistrations(
    browser: ExtensionRegistrationMigrationBrowser,
    registrations: ExtensionLaunchRegistration[],
  ): Promise<void> {
    if (!registrations.some((registration) => registration.migrationRequired)) return;
    const extensionService = this.options.extensionService;
    if (!extensionService) throw new Error("Extension registration migration service is unavailable");
    await migrateExtensionRegistrations(
      browser,
      registrations,
      (registration) => extensionService.markRegistrationReady(registration),
      EXTENSION_REGISTRATION_MIGRATION_TIMEOUT_MS,
    );
  }

  private async applyGithubMirrorFetch(): Promise<void> {
    if (!this.options.readSettings) return;
    const settings = normalizeSettings(await this.options.readSettings());
    const resolution = await this.githubMirrorProbeService.resolvePrefix(settings);
    applyGithubMirrorFetch(settings, resolution?.prefix);
  }
}

export function buildExtensionRegistrationPreflightLaunchOptions(
  userDataDir: string,
  executablePath: string,
  timeoutMs = EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT_MS,
  launch: Omit<RegistrationPreflightArgsInput, "userDataDir"> = {},
): ExtensionRegistrationPreflightLaunchOptions {
  const resolvedUserDataDir = path.resolve(userDataDir);
  return {
    userDataDir: resolvedUserDataDir,
    executablePath,
    args: buildRegistrationPreflightArgs({ ...launch, userDataDir: resolvedUserDataDir }),
    timeout: Math.max(1, timeoutMs),
    spawnOptions: {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    },
  };
}

async function assertRegistrationPreflightBinary(executablePath: string): Promise<void> {
  if (!path.isAbsolute(executablePath)) {
    throw Object.assign(new Error("Extension registration preflight requires an absolute Chromium binary path"), {
      status: 409,
      code: "BROWSER_CORE_BINARY_INVALID",
    });
  }
  try {
    const stats = await fs.stat(executablePath);
    if (!stats.isFile()) throw new Error("path is not a file");
  } catch (error) {
    throw Object.assign(
      new Error(`Extension registration preflight Chromium binary is unavailable: ${(error as Error).message}`),
      { status: 409, code: "BROWSER_CORE_BINARY_INVALID" },
    );
  }
}

/** @internal Exported for deterministic filesystem contract tests. */
export async function prepareExtensionRegistrationPreflightUserDataDir(userDataDir: string): Promise<string> {
  const resolvedUserDataDir = path.resolve(userDataDir);
  await fs.mkdir(resolvedUserDataDir, { recursive: true });
  const activePortPath = path.join(resolvedUserDataDir, "DevToolsActivePort");
  await fs.rm(activePortPath, { force: true });
  return activePortPath;
}

export type DevToolsActivePort = {
  port: number;
  browserWebSocketPath: string;
};

export function parseDevToolsActivePort(value: string): DevToolsActivePort {
  const lines = value.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim());
  const portText = lines[0] ?? "";
  const browserWebSocketPath = lines[1] ?? "";
  if (!/^[0-9]+$/.test(portText)) throw new Error("DevToolsActivePort does not contain a numeric port");
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("DevToolsActivePort contains an invalid port");
  }
  if (!/^\/devtools\/browser\/[A-Za-z0-9._-]+$/.test(browserWebSocketPath)) {
    throw new Error("DevToolsActivePort contains an invalid browser WebSocket path");
  }
  return { port, browserWebSocketPath };
}

type RawCdpEndpoint = {
  browserWebSocketUrl: string;
  pageWebSocketUrl: string;
};

type ChildExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

/** @internal Exported for deterministic child-process lifecycle tests. */
export function rawCdpRegistrationPreflightProcess(
  child: ChildProcess,
  activePortPath: string,
  timeoutMs: number,
): ExtensionRegistrationPreflightProcess {
  let stderrTail = "";
  child.stdout?.resume();
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-8_192);
  });

  let exited: ChildExit | undefined;
  let childError: Error | undefined;
  let confirmExit!: (result: ChildExit) => void;
  const confirmedExitPromise = new Promise<ChildExit>((resolve) => {
    confirmExit = resolve;
  });
  const exitPromise = new Promise<ChildExit>((resolve) => {
    let settled = false;
    const finishOutcome = (result: ChildExit) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (error) => {
      childError = error;
      const result = { code: null, signal: null, error };
      finishOutcome(result);
      // Node does not emit `exit` when spawn itself fails. In that one unambiguous case `pid` was never
      // assigned, so no Chromium process can own the profile and cancellation must not retain a false
      // generation hold. Errors from an already-started child keep its numeric pid and still require the
      // real exit event below before the profile is released.
      if (child.pid === undefined) {
        exited = result;
        confirmExit(result);
      }
    });
    child.once("exit", (code, signal) => {
      const result = { code, signal };
      exited = result;
      finishOutcome(result);
      confirmExit(result);
    });
    if (child.exitCode !== null || child.signalCode !== null) {
      const result = { code: child.exitCode, signal: child.signalCode };
      exited = result;
      finishOutcome(result);
      confirmExit(result);
    }
  });

  let endpoint: RawCdpEndpoint | undefined;
  let endpointPromise: Promise<RawCdpEndpoint> | undefined;
  const resolveEndpoint = () => {
    endpointPromise ??= waitForRawCdpEndpoint(
      activePortPath,
      exitPromise,
      () => stderrTail,
      timeoutMs,
    ).then((value) => {
      endpoint = value;
      return value;
    });
    return endpointPromise;
  };

  const cleanupBudgetMs = registrationPreflightCleanupBudgetMs(timeoutMs);
  let cancellationRequested = false;
  const closeAttempt = idempotentAsync(async () => {
    if (!exited) child.kill();
    // The owning SessionService bounds this promise and retains the generation hold when needed. Keep
    // observing the exact exit event after that bound so a late-but-confirmed forced exit can release the
    // hold instead of leaving the profile falsely busy for the rest of the sidecar process.
    await confirmedExitPromise;
  });
  const close = () => {
    cancellationRequested = true;
    return closeAttempt();
  };

  let finishPromise: Promise<void> | undefined;
  const finish = () => {
    finishPromise ??= (async () => {
      const finishStartedAt = Date.now();
      const failAfterCleanup = async (error: Error): Promise<never> => {
        // close() may force termination. Await it so callers can distinguish a failed flush with a free
        // profile from an unconfirmed process that must retain its generation hold.
        await close();
        throw error;
      };
      if (exited) {
        return failAfterCleanup(registrationPreflightGracefulCloseError(
          "Chromium exited before Browser.close could confirm a registration flush",
          "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_FAILED",
        ));
      }
      if (cancellationRequested) {
        return failAfterCleanup(registrationPreflightGracefulCloseError(
          "Extension registration preflight was cancelled before graceful completion",
          "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_CANCELLED",
        ));
      }
      if (childError) {
        return failAfterCleanup(registrationPreflightGracefulCloseError(
          `Chromium process error: ${childError.message}`,
          "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_FAILED",
          childError,
        ));
      }

      const currentEndpoint = endpoint ?? await resolveEndpoint();
      const commandBudget = cleanupBudgetMs;
      try {
        await boundedRegistrationPreflightOperation(
          withRawCdpConnection(currentEndpoint.browserWebSocketUrl, commandBudget, async (connection) => {
            await connection.send("Browser.close", {});
          }),
          commandBudget,
          "Browser close",
        );
      } catch (error) {
        return failAfterCleanup(registrationPreflightGracefulCloseError(
          `Browser.close failed: ${error instanceof Error ? error.message : String(error)}`,
          "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_FAILED",
          error,
        ));
      }

      const remaining = Math.max(1, timeoutMs - (Date.now() - finishStartedAt));
      const naturallyExited = await raceTimeout(exitPromise, remaining);
      if (naturallyExited && !cancellationRequested) {
        const exit = await exitPromise;
        if (!exit.error && exit.signal === null && exit.code === 0) return;
        return failAfterCleanup(registrationPreflightGracefulCloseError(
          `Chromium exited abnormally after Browser.close: ${childExitDetail(exit)}`,
          "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_FAILED",
          exit.error,
        ));
      }
      return failAfterCleanup(registrationPreflightGracefulCloseError(
        cancellationRequested
          ? "Extension registration preflight was cancelled before graceful completion"
          : "Chromium did not exit naturally after Browser.close within the graceful flush budget",
        cancellationRequested
          ? "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_CANCELLED"
          : "EXTENSION_REGISTRATION_PREFLIGHT_GRACEFUL_CLOSE_TIMEOUT",
      ));
    })();
    return finishPromise;
  };

  return {
    clearServiceWorkers: async (origins) => {
      for (const origin of origins) assertExtensionOrigin(origin);
      const currentEndpoint = await resolveEndpoint();
      await withRawCdpConnection(currentEndpoint.pageWebSocketUrl, timeoutMs, async (connection) => {
        for (const origin of origins) {
          await connection.send("Storage.clearDataForOrigin", {
            origin,
            storageTypes: "service_workers",
          });
        }
      });
    },
    loadUnpackedExtensions: async (registrations) => {
      const currentEndpoint = await resolveEndpoint();
      await withRawCdpConnection(currentEndpoint.browserWebSocketUrl, timeoutMs, async (connection) => {
        await loadUnpackedExtensionRegistrations(connection, registrations);
      });
    },
    finish,
    close,
    pageUrl: () => "about:blank",
  };
}

function registrationPreflightCleanupBudgetMs(timeoutMs: number): number {
  return Math.max(1, Math.min(EXTENSION_REGISTRATION_PREFLIGHT_CLOSE_GRACE_MS, timeoutMs));
}

function registrationPreflightFinishBudgetMs(timeoutMs: number): number {
  return Math.max(1, timeoutMs) + registrationPreflightCleanupBudgetMs(timeoutMs);
}

function registrationPreflightGracefulCloseError(
  message: string,
  code: string,
  cause?: unknown,
): Error {
  return Object.assign(new Error(`Extension registration preflight did not flush registration state: ${message}`, {
    cause,
  }), { status: 409, code });
}

function childExitDetail(exit: ChildExit): string {
  return exit.error?.message
    ?? `exit code ${exit.code ?? "null"}${exit.signal ? `, signal ${exit.signal}` : ""}`;
}

async function waitForRawCdpEndpoint(
  activePortPath: string,
  exitPromise: Promise<ChildExit>,
  stderr: () => string,
  timeoutMs: number,
): Promise<RawCdpEndpoint> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  let lastError: unknown;
  while (Date.now() < deadline) {
    const exited = await promiseState(exitPromise);
    if (exited.settled) throw childExitedBeforeCdp(exited.value, stderr());
    try {
      const activePort = parseDevToolsActivePort(await fs.readFile(activePortPath, "utf8"));
      const requestTimeout = Math.max(1, Math.min(1_000, deadline - Date.now()));
      const version = await fetchLoopbackJson(
        `http://127.0.0.1:${activePort.port}/json/version`,
        requestTimeout,
      ) as { webSocketDebuggerUrl?: unknown };
      const targets = await fetchLoopbackJson(
        `http://127.0.0.1:${activePort.port}/json/list`,
        requestTimeout,
      );
      const browserWebSocketUrl = loopbackWebSocketUrl(
        version.webSocketDebuggerUrl,
        activePort.port,
        "browser",
      );
      if (new URL(browserWebSocketUrl).pathname !== activePort.browserWebSocketPath) {
        throw new Error("DevTools browser WebSocket path does not match DevToolsActivePort");
      }
      if (!Array.isArray(targets)) throw new Error("DevTools target list is not an array");
      const pageTarget = targets.find((target) => (
        target
        && typeof target === "object"
        && (target as { type?: unknown }).type === "page"
        && typeof (target as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl === "string"
      )) as { webSocketDebuggerUrl: string } | undefined;
      if (!pageTarget) throw new Error("DevTools did not expose a page target");
      const pageWebSocketUrl = loopbackWebSocketUrl(
        pageTarget.webSocketDebuggerUrl,
        activePort.port,
        "page",
      );
      return { browserWebSocketUrl, pageWebSocketUrl };
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
  }
  const exited = await promiseState(exitPromise);
  if (exited.settled) throw childExitedBeforeCdp(exited.value, stderr());
  throw Object.assign(new Error(
    `Extension registration preflight DevTools endpoint timed out: ${
      lastError instanceof Error ? lastError.message : String(lastError ?? "endpoint unavailable")
    }${stderr() ? `; chromium=${stderr().trim()}` : ""}`,
  ), {
    status: 409,
    code: "EXTENSION_REGISTRATION_PREFLIGHT_ENDPOINT_TIMEOUT",
  });
}

async function fetchLoopbackJson(url: string, timeoutMs: number): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error("DevTools HTTP endpoint must use IPv4 loopback");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const response = await fetch(parsed, { signal: controller.signal });
    if (!response.ok) throw new Error(`DevTools endpoint returned HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function loopbackWebSocketUrl(value: unknown, expectedPort: number, kind: string): string {
  if (typeof value !== "string") throw new Error(`DevTools ${kind} WebSocket URL is missing`);
  const parsed = new URL(value);
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`DevTools ${kind} WebSocket URL uses an invalid protocol`);
  }
  const expectedPath = kind === "browser" ? "browser" : "page";
  if (!(new RegExp(`^/devtools/${expectedPath}/[A-Za-z0-9._-]+$`)).test(parsed.pathname)) {
    throw new Error(`DevTools ${kind} WebSocket URL uses an invalid path`);
  }
  // Never trust the host returned by the debugging endpoint. Preserve only its validated path and force
  // the transport back onto the exact IPv4 loopback port Chromium published in DevToolsActivePort.
  return `ws://127.0.0.1:${expectedPort}${parsed.pathname}${parsed.search}`;
}

export type RawCdpConnection = {
  send: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

/** @internal Exported for deterministic extension-registration command tests. */
export async function loadUnpackedExtensionRegistrations(
  connection: RawCdpConnection,
  registrations: ExtensionLaunchRegistration[],
): Promise<void> {
  for (const registration of registrations) assertRegistrationPreflightLoad(registration);
  for (const registration of registrations) {
    const result = await connection.send("Extensions.loadUnpacked", { path: registration.runtimePath });
    const loadedId = readLoadedExtensionId(result);
    if (loadedId !== registration.browserExtensionId) {
      throw registrationPreflightLoadError(
        registration,
        `Chromium returned extension ID ${loadedId ?? "<missing>"}`,
      );
    }
  }
}

/** @internal Exported for deterministic WebSocket failure/timeout tests. */
export async function withRawCdpConnection<Result>(
  url: string,
  timeoutMs: number,
  work: (connection: RawCdpConnection) => Promise<Result>,
): Promise<Result> {
  const parsed = new URL(url);
  if (parsed.protocol !== "ws:" || parsed.hostname !== "127.0.0.1") {
    throw new Error("DevTools WebSocket must use IPv4 loopback");
  }
  if (typeof WebSocket !== "function") {
    throw Object.assign(new Error("The Node.js WebSocket API is unavailable"), {
      status: 409,
      code: "EXTENSION_REGISTRATION_PREFLIGHT_WEBSOCKET_UNAVAILABLE",
    });
  }
  const socket = new WebSocket(parsed);
  try {
    await boundedRegistrationPreflightOperation(new Promise<void>((resolve, reject) => {
      const opened = () => {
        cleanup();
        resolve();
      };
      const failed = () => {
        cleanup();
        reject(new Error("DevTools WebSocket failed to open"));
      };
      const closed = () => {
        cleanup();
        reject(new Error("DevTools WebSocket closed before opening"));
      };
      const cleanup = () => {
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", closed);
      };
      socket.addEventListener("open", opened);
      socket.addEventListener("error", failed);
      socket.addEventListener("close", closed);
    }), timeoutMs, "WebSocket open");

    let commandId = 0;
    const connection: RawCdpConnection = {
      send: async (method, params) => {
        const id = ++commandId;
        const response = new Promise<unknown>((resolve, reject) => {
          const message = (event: MessageEvent) => {
            try {
              const payload = JSON.parse(String(event.data)) as {
                id?: unknown;
                result?: unknown;
                error?: { message?: unknown };
              };
              if (payload.id !== id) return;
              cleanup();
              if (payload.error) reject(new Error(
                typeof payload.error.message === "string" ? payload.error.message : `${method} failed`,
              ));
              else resolve(payload.result);
            } catch (error) {
              cleanup();
              reject(error);
            }
          };
          const failed = () => {
            cleanup();
            reject(new Error(`DevTools WebSocket failed during ${method}`));
          };
          const closed = () => {
            cleanup();
            reject(new Error(`DevTools WebSocket closed during ${method}`));
          };
          const cleanup = () => {
            socket.removeEventListener("message", message);
            socket.removeEventListener("error", failed);
            socket.removeEventListener("close", closed);
          };
          socket.addEventListener("message", message);
          socket.addEventListener("error", failed);
          socket.addEventListener("close", closed);
          try {
            socket.send(JSON.stringify({ id, method, params }));
          } catch (error) {
            cleanup();
            reject(error);
          }
        });
        return boundedRegistrationPreflightOperation(response, timeoutMs, `WebSocket command ${method}`);
      },
    };
    return await work(connection);
  } finally {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  }
}

function assertExtensionOrigin(origin: string): void {
  if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    throw new Error(`Invalid extension origin for registration preflight: ${origin}`);
  }
}

function assertRegistrationPreflightLoad(registration: ExtensionLaunchRegistration): void {
  assertExtensionOrigin(`chrome-extension://${registration.browserExtensionId}`);
  if (!path.isAbsolute(registration.runtimePath)) {
    throw registrationPreflightLoadError(registration, "runtime path must be absolute");
  }
}

function readLoadedExtensionId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const id = (result as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function registrationPreflightLoadError(
  registration: ExtensionLaunchRegistration,
  detail: string,
): Error {
  return Object.assign(
    new Error(`Extension ${registration.name} preflight load failed: ${detail}`),
    { status: 409, code: "EXTENSION_REGISTRATION_PREFLIGHT_LOAD_FAILED" },
  );
}

async function promiseState<Value>(promise: Promise<Value>): Promise<
  { settled: false } | { settled: true; value: Value }
> {
  const marker = {};
  const result = await Promise.race([promise, Promise.resolve(marker)]);
  return result === marker
    ? { settled: false }
    : { settled: true, value: result as Value };
}

function childExitedBeforeCdp(exit: ChildExit, stderr: string): Error {
  const detail = childExitDetail(exit);
  return Object.assign(new Error(
    `Extension registration preflight Chromium exited before DevTools was ready: ${detail}${
      stderr ? `; chromium=${stderr.trim()}` : ""
    }`,
  ), {
    status: 409,
    code: "EXTENSION_REGISTRATION_PREFLIGHT_EARLY_EXIT",
  });
}

async function boundedRegistrationPreflightOperation<Result>(
  work: Promise<Result>,
  timeoutMs: number,
  operation: string,
): Promise<Result> {
  const settled = work.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    settled,
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(1, timeoutMs));
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === "fulfilled") return outcome.value;
  if (outcome.kind === "rejected") throw outcome.error;
  throw Object.assign(new Error(`Extension registration preflight ${operation} timed out`), {
    status: 409,
    code: "EXTENSION_REGISTRATION_PREFLIGHT_TIMEOUT",
    operation,
  });
}

export async function migrateExtensionRegistrations(
  browser: ExtensionRegistrationMigrationBrowser,
  registrations: ExtensionLaunchRegistration[],
  markReady: (registration: ExtensionLaunchRegistration) => Promise<void>,
  timeoutMs = EXTENSION_REGISTRATION_MIGRATION_TIMEOUT_MS,
): Promise<void> {
  const pending = registrations.filter((registration) => registration.migrationRequired);
  if (pending.length === 0) return;

  const needingToggle: ExtensionLaunchRegistration[] = [];
  for (const registration of pending) {
    if (!(await isRegistrationCurrent(browser, registration, timeoutMs))) needingToggle.push(registration);
  }

  if (needingToggle.length > 0) {
    const first = needingToggle[0]!;
    const managementPageWork = Promise.resolve().then(() => browser.openManagementPage());
    let managementPage: ExtensionRegistrationManagementPage;
    try {
      managementPage = await boundedExtensionRegistrationMigrationOperation(
        managementPageWork,
        timeoutMs,
        first,
        "management page open",
      );
    } catch (error) {
      void managementPageWork.then(
        (latePage) => Promise.resolve().then(() => latePage.close()).catch(() => undefined),
        () => undefined,
      );
      throw error;
    }
    let primaryError: unknown;
    let hasPrimaryError = false;
    try {
      for (const registration of needingToggle) {
        const current = await boundedExtensionRegistrationMigrationOperation(
          Promise.resolve().then(() => managementPage.inspect(registration.browserExtensionId)),
          timeoutMs,
          registration,
          "management inspection",
        );
        assertManagedRegistration(current, registration, true);
        if (current.enabled) {
          await boundedExtensionRegistrationMigrationOperation(
            Promise.resolve().then(() => managementPage.setEnabled(registration.browserExtensionId, false)),
            timeoutMs,
            registration,
            "disable",
          );
          const disabled = await boundedExtensionRegistrationMigrationOperation(
            Promise.resolve().then(() => managementPage.inspect(registration.browserExtensionId)),
            timeoutMs,
            registration,
            "disabled-state inspection",
          );
          assertManagedRegistration(disabled, registration, false);
          if (disabled.enabled) throw registrationMigrationError(registration, "extension did not become disabled");
        }
        await boundedExtensionRegistrationMigrationOperation(
          Promise.resolve().then(() => managementPage.setEnabled(registration.browserExtensionId, true)),
          timeoutMs,
          registration,
          "enable",
        );
        const enabled = await boundedExtensionRegistrationMigrationOperation(
          Promise.resolve().then(() => managementPage.inspect(registration.browserExtensionId)),
          timeoutMs,
          registration,
          "enabled-state inspection",
        );
        assertManagedRegistration(enabled, registration, false);
        if (!enabled.enabled) throw registrationMigrationError(registration, "extension did not become enabled");
      }
    } catch (error) {
      hasPrimaryError = true;
      primaryError = error;
      throw error;
    } finally {
      try {
        await boundedExtensionRegistrationMigrationOperation(
          Promise.resolve().then(() => managementPage.close()),
          timeoutMs,
          first,
          "management page close",
        );
      } catch (closeError) {
        if (!hasPrimaryError) throw closeError;
        attachSecondaryCleanupDiagnostic(
          primaryError,
          "Extension registration management page close failed",
          closeError,
        );
      }
    }
  }

  // Verify every pending registration before persisting any completion marker. If one toggle fails,
  // successful earlier registrations remain pending and the next launch can prove them current without
  // toggling them a second time.
  for (const registration of pending) {
    await waitForRegistrationCurrent(browser, registration, timeoutMs);
  }
  for (const registration of pending) {
    await boundedExtensionRegistrationMigrationOperation(
      Promise.resolve().then(() => markReady(registration)),
      timeoutMs,
      registration,
      "completion marker write",
    );
  }
}

/**
 * Whether Chromium is running the wrapper this registration describes.
 *
 * The wrapper URL is content-addressed: its name embeds the signature, which is a digest of the
 * manifest, the lifecycle config (runtimeRevision included) and the source revision. A worker at
 * exactly that URL therefore *is* the right runtime — the IndexedDB record is a second, asynchronously
 * written copy of a fact the URL already proves.
 *
 * The revision is still read and compared as a corroborating signal, but it is not allowed to gate the
 * answer. That record is only written from onInstalled/onStartup, so a worker started by any other event
 * (a re-bound extension whose wrapper begins executing without a lifecycle event, or one whose main
 * thread is still busy when the probe arrives) can hold the previous revision for arbitrarily long. Treating
 * that as "not migrated" is what made a delete-and-reinstall fail with a registration-migration timeout
 * even though the correct worker was running the whole time.
 */
async function isRegistrationCurrent(
  browser: Pick<ExtensionRegistrationMigrationBrowser, "listWorkers">,
  registration: ExtensionLaunchRegistration,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const expectedUrl = expectedWorkerUrl(registration);
  const enumerationTimeoutMs = remainingRegistrationMigrationBudget(
    deadline,
    registration,
    "service-worker enumeration",
  );
  const workers = await boundedExtensionRegistrationMigrationOperation(
    Promise.resolve().then(() => browser.listWorkers()),
    enumerationTimeoutMs,
    registration,
    "service-worker enumeration",
  );
  for (const worker of workers) {
    if (worker.url !== expectedUrl) continue;
    // The URL is content-addressed, so a worker here is already the right wrapper. The persisted
    // revision is the corroborating signal: when it reads and differs, this is a genuinely stale
    // registration and the management toggle must run; when it cannot be read at all — no database yet,
    // or a main thread still busy past the budget — the URL match stands, because a record that was
    // never written is not evidence that the loaded wrapper is wrong.
    let revision: string | undefined;
    try {
      const revisionTimeoutMs = remainingRegistrationMigrationBudget(
        deadline,
        registration,
        "service-worker lifecycle-state read",
      );
      revision = await boundedExtensionRegistrationMigrationOperation(
        Promise.resolve().then(() => worker.readRuntimeRevision()),
        revisionTimeoutMs,
        registration,
        "service-worker lifecycle-state read",
      );
    } catch (error) {
      if ((error as { registrationMigrationTimedOut?: boolean }).registrationMigrationTimedOut) {
        // Ran out of budget on a read that the URL identity makes non-essential: stop waiting.
        return true;
      }
      // A missing/unreadable lifecycle database is not proof of a wrong registration.
      return true;
    }
    return revision === registration.runtimeRevision;
  }
  return false;
}

function remainingRegistrationMigrationBudget(
  deadline: number,
  registration: ExtensionLaunchRegistration,
  operation: string,
): number {
  const remaining = deadline - Date.now();
  if (remaining > 0) return remaining;
  throw Object.assign(
    registrationMigrationError(registration, `${operation} timed out`),
    { registrationMigrationTimedOut: true, operation },
  );
}

async function waitForRegistrationCurrent(
  browser: Pick<ExtensionRegistrationMigrationBrowser, "listWorkers">,
  registration: ExtensionLaunchRegistration,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    const remainingBeforeProbe = deadline - Date.now();
    if (remainingBeforeProbe <= 0) break;
    if (await isRegistrationCurrent(browser, registration, remainingBeforeProbe)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  } while (Date.now() <= deadline);
  throw registrationMigrationError(
    registration,
    `timed out waiting for ${expectedWorkerUrl(registration)} with runtime revision ${registration.runtimeRevision}`,
  );
}

async function boundedExtensionRegistrationMigrationOperation<Result>(
  work: Promise<Result>,
  timeoutMs: number,
  registration: ExtensionLaunchRegistration,
  operation: string,
): Promise<Result> {
  const settled = work.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    settled,
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(1, timeoutMs));
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === "fulfilled") return outcome.value;
  if (outcome.kind === "rejected") throw outcome.error;
  throw Object.assign(
    registrationMigrationError(registration, `${operation} timed out`),
    { registrationMigrationTimedOut: true, operation },
  );
}

function assertManagedRegistration(
  actual: ExtensionRegistrationManagementInfo,
  registration: ExtensionLaunchRegistration,
  requireModifiable: boolean,
): void {
  if (actual.id !== registration.browserExtensionId) {
    throw registrationMigrationError(
      registration,
      `management returned extension ID ${actual.id || "<missing>"}`,
    );
  }
  if (!actual.path || !sameRuntimePath(actual.path, registration.runtimePath)) {
    throw registrationMigrationError(
      registration,
      `loaded path ${actual.path || "<missing>"} does not match runtime ${registration.runtimePath}`,
    );
  }
  if (requireModifiable && actual.mayDisable !== true) {
    throw registrationMigrationError(registration, "extension cannot be safely enabled or disabled");
  }
}

function sameRuntimePath(actual: string, expected: string): boolean {
  if (!path.isAbsolute(actual) || !path.isAbsolute(expected)) return false;
  const actualPath = path.normalize(path.resolve(actual));
  const expectedPath = path.normalize(path.resolve(expected));
  return process.platform === "win32"
    ? actualPath.toLocaleLowerCase("en-US") === expectedPath.toLocaleLowerCase("en-US")
    : actualPath === expectedPath;
}

function expectedWorkerUrl(registration: ExtensionLaunchRegistration): string {
  const relativePath = registration.workerRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return new URL(relativePath, `chrome-extension://${registration.browserExtensionId}/`).href;
}

function registrationMigrationError(registration: ExtensionLaunchRegistration, detail: string): Error {
  return Object.assign(new Error(`Extension ${registration.name} registration migration failed: ${detail}`), {
    status: 409,
    code: "EXTENSION_REGISTRATION_MIGRATION_FAILED",
  });
}

export async function recoverRegisteredExtensionPages(
  browser: RegisteredExtensionPageRecoveryBrowser,
  registrations: ExtensionLaunchRegistration[],
  timeoutMs = EXTENSION_PAGE_RECOVERY_TIMEOUT_MS,
): Promise<ExtensionPageRecoveryReport> {
  const report: ExtensionPageRecoveryReport = { recovered: [], warnings: [] };
  if (registrations.length === 0) return report;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  let targets: RegisteredExtensionPageTarget[];
  try {
    targets = await boundedExtensionPageRecoveryOperation(
      () => browser.listExtensionPages(),
      deadline,
      "page enumeration",
    );
  } catch (error) {
    report.warnings.push(`Extension page recovery could not enumerate pages: ${errorMessage(error)}`);
    return report;
  }

  for (const target of targets) {
    if (Date.now() >= deadline) break;
    let before: ExtensionPageRootFrame;
    try {
      before = await target.readRootFrame(Math.max(1, deadline - Date.now()));
    } catch (error) {
      report.warnings.push(`Extension page recovery could not inspect a page: ${errorMessage(error)}`);
      continue;
    }
    const candidate = registeredExtensionErrorNavigation(before, registrations);
    if (!candidate) continue;

    try {
      await waitForRegistrationCurrent(
        browser,
        candidate.registration,
        Math.max(1, deadline - Date.now()),
      );
      await boundedExtensionPageRecoveryOperation(
        () => target.reload(),
        deadline,
        "page reload",
      );
      const after = await target.readRootFrame(Math.max(1, deadline - Date.now()));
      if (!isRegisteredExtensionOrigin(after.url, candidate.registration.browserExtensionId)) {
        throw new Error(`reload remained at ${after.url || "<missing>"}`);
      }
      report.recovered.push(candidate.unreachableUrl);
    } catch (error) {
      report.warnings.push(
        `${candidate.registration.name} page ${candidate.unreachableUrl} was not recovered: ${errorMessage(error)}`,
      );
    }
  }
  return report;
}

export function registeredExtensionErrorNavigation(
  frame: ExtensionPageRootFrame,
  registrations: ExtensionLaunchRegistration[],
): { registration: ExtensionLaunchRegistration; unreachableUrl: string } | undefined {
  if (frame.url !== "chrome-error://chromewebdata/" || !frame.unreachableUrl) return undefined;
  let unreachable: URL;
  try {
    unreachable = new URL(frame.unreachableUrl);
  } catch {
    return undefined;
  }
  if (unreachable.protocol !== "chrome-extension:" || !/^[a-p]{32}$/.test(unreachable.hostname)) return undefined;
  const registration = registrations.find((candidate) => candidate.browserExtensionId === unreachable.hostname);
  return registration ? { registration, unreachableUrl: unreachable.href } : undefined;
}

function isRegisteredExtensionOrigin(url: string, extensionId: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "chrome-extension:" && parsed.hostname === extensionId;
  } catch {
    return false;
  }
}

async function boundedExtensionPageRecoveryOperation<Result>(
  startWork: () => Promise<Result>,
  deadline: number,
  operation: string,
): Promise<Result> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`${operation} timed out`);
  const work = Promise.resolve().then(startWork);
  const settled = work.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    settled,
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === "fulfilled") return outcome.value;
  if (outcome.kind === "rejected") throw outcome.error;
  throw new Error(`${operation} timed out`);
}

function recordExtensionPageRecovery(session: RunningSession, report: ExtensionPageRecoveryReport): void {
  if (report.recovered.length > 0) {
    pushSessionEvent(session, "info", "扩展页面已恢复", report.recovered.join("；"));
  }
  for (const warning of report.warnings) {
    pushSessionEvent(session, "warn", "扩展页面恢复警告", warning);
  }
}

/** @internal Exported for the production-faithful Chromium registration migration fixture. */
export function playwrightRegistrationMigrationBrowser(
  context: BrowserContext,
): ExtensionRegistrationMigrationBrowser & RegisteredExtensionPageRecoveryBrowser {
  return {
    listWorkers: async () => context.serviceWorkers().map((worker) => ({
      url: worker.url(),
      readRuntimeRevision: () => worker.evaluate(readLifecycleRuntimeRevisionInWorker),
    })),
    openManagementPage: async () => {
      const page = await context.newPage();
      try {
        await page.goto("chrome://extensions/", { waitUntil: "domcontentloaded", timeout: 30_000 });
        const evaluate = page.evaluate.bind(page) as unknown as RegistrationPageEvaluator;
        return registrationManagementPage(
          evaluate,
          () => page.close(),
        );
      } catch (error) {
        await page.close().catch(() => undefined);
        throw error;
      }
    },
    listExtensionPages: async () => context.pages().map((page) => ({
      readRootFrame: (timeoutMs = EXTENSION_PAGE_RECOVERY_TIMEOUT_MS) => readRootFrameFromCdpSession(
        async () => await context.newCDPSession(page) as unknown as BrowserPageCdpSession,
        timeoutMs,
      ),
      reload: async () => {
        await page.reload({ waitUntil: "domcontentloaded", timeout: EXTENSION_PAGE_RECOVERY_TIMEOUT_MS });
      },
    })),
  };
}

async function readRootFrameFromCdpSession(
  createSession: () => Promise<BrowserPageCdpSession>,
  timeoutMs: number,
): Promise<ExtensionPageRootFrame> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const creation = createSession();
  let creationAdopted = false;
  let session: BrowserPageCdpSession;
  try {
    session = await boundedCdpRootFrameRead(
      creation,
      Math.max(1, deadline - Date.now()),
      "CDP page-session creation",
    ) as BrowserPageCdpSession;
    creationAdopted = true;
  } catch (error) {
    void creation.then(
      (lateSession) => {
        if (!creationAdopted) void lateSession.detach?.().catch(() => undefined);
      },
      () => undefined,
    );
    throw error;
  }
  try {
    const result = await boundedCdpRootFrameRead(
      session.send("Page.getFrameTree", {}),
      Math.max(1, deadline - Date.now()),
      "CDP Page.getFrameTree",
    );
    return parseExtensionPageRootFrame(result);
  } finally {
    void session.detach?.().catch(() => undefined);
  }
}

async function boundedCdpRootFrameRead(
  work: Promise<unknown>,
  timeoutMs: number,
  operation: string,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = work.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  const outcome = await Promise.race([
    settled,
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(1, timeoutMs));
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === "fulfilled") return outcome.value;
  if (outcome.kind === "rejected") throw outcome.error;
  throw new Error(`${operation} timed out`);
}

function parseExtensionPageRootFrame(result: unknown): ExtensionPageRootFrame {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("CDP Page.getFrameTree returned invalid data");
  }
  const frameTree = (result as { frameTree?: unknown }).frameTree;
  if (!frameTree || typeof frameTree !== "object" || Array.isArray(frameTree)) {
    throw new Error("CDP Page.getFrameTree omitted the root frame tree");
  }
  const frame = (frameTree as { frame?: unknown }).frame;
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    throw new Error("CDP Page.getFrameTree omitted the root frame");
  }
  const url = (frame as { url?: unknown }).url;
  const unreachableUrl = (frame as { unreachableUrl?: unknown }).unreachableUrl;
  if (typeof url !== "string") throw new Error("CDP root frame omitted its URL");
  return {
    url,
    unreachableUrl: typeof unreachableUrl === "string" ? unreachableUrl : undefined,
  };
}

type RegistrationPageEvaluator = <Result, Argument>(
  pageFunction: (argument: Argument) => Result | Promise<Result>,
  argument: Argument,
) => Promise<Result>;

function registrationManagementPage(
  evaluate: RegistrationPageEvaluator,
  close: () => Promise<void>,
): ExtensionRegistrationManagementPage {
  return {
    inspect: (extensionId) => evaluate(inspectManagedExtensionInBrowser, extensionId),
    setEnabled: (extensionId, enabled) => evaluate(
      setManagedExtensionEnabledInBrowser,
      { extensionId, enabled },
    ),
    close,
  };
}

async function inspectManagedExtensionInBrowser(
  extensionId: string,
): Promise<ExtensionRegistrationManagementInfo> {
  const runtime = globalThis as typeof globalThis & {
    chrome?: {
      management?: {
        get?: (
          id: string,
          callback: (info?: { id?: unknown; enabled?: unknown; mayDisable?: unknown }) => void,
        ) => void;
      };
      developerPrivate?: {
        getExtensionsInfo?: (
          options: { includeDisabled: boolean; includeTerminated: boolean },
          callback: (extensions?: Array<{ id?: unknown; path?: unknown }>) => void,
        ) => void;
      };
      runtime?: { lastError?: { message?: string } };
    };
  };
  const chromeApi = runtime.chrome;
  if (typeof chromeApi?.management?.get !== "function") throw new Error("chrome.management.get is unavailable");
  if (typeof chromeApi.developerPrivate?.getExtensionsInfo !== "function") {
    throw new Error("chrome.developerPrivate.getExtensionsInfo is unavailable");
  }
  const management = await new Promise<{ id?: unknown; enabled?: unknown; mayDisable?: unknown }>((resolve, reject) => {
    chromeApi.management!.get!(extensionId, (info) => {
      const message = chromeApi.runtime?.lastError?.message;
      if (message) reject(new Error(message));
      else if (!info) reject(new Error(`Extension ${extensionId} is not managed by Chromium`));
      else resolve(info);
    });
  });
  const extensions = await new Promise<Array<{ id?: unknown; path?: unknown }>>((resolve, reject) => {
    chromeApi.developerPrivate!.getExtensionsInfo!(
      { includeDisabled: true, includeTerminated: true },
      (infos) => {
        const message = chromeApi.runtime?.lastError?.message;
        if (message) reject(new Error(message));
        else resolve(infos ?? []);
      },
    );
  });
  const privateInfo = extensions.find((candidate) => candidate.id === extensionId);
  if (!privateInfo) throw new Error(`Extension ${extensionId} is missing from chrome://extensions`);
  if (
    typeof management.id !== "string"
    || typeof management.enabled !== "boolean"
    || typeof management.mayDisable !== "boolean"
  ) throw new Error(`Extension ${extensionId} returned invalid management metadata`);
  return {
    id: management.id,
    enabled: management.enabled,
    mayDisable: management.mayDisable,
    path: typeof privateInfo.path === "string" ? privateInfo.path : undefined,
  };
}

async function setManagedExtensionEnabledInBrowser(
  input: { extensionId: string; enabled: boolean },
): Promise<void> {
  const runtime = globalThis as typeof globalThis & {
    chrome?: {
      management?: {
        setEnabled?: (extensionId: string, enabled: boolean, callback: () => void) => void;
      };
      runtime?: { lastError?: { message?: string } };
    };
  };
  const chromeApi = runtime.chrome;
  if (typeof chromeApi?.management?.setEnabled !== "function") {
    throw new Error("chrome.management.setEnabled is unavailable");
  }
  await new Promise<void>((resolve, reject) => {
    chromeApi.management!.setEnabled!(input.extensionId, input.enabled, () => {
      const message = chromeApi.runtime?.lastError?.message;
      if (message) reject(new Error(message));
      else resolve();
    });
  });
}

async function readLifecycleRuntimeRevisionInWorker(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const openRequest = indexedDB.open("__cbpanel_extension_lifecycle_v1", 1);
    let missingDatabase = false;
    openRequest.onupgradeneeded = () => {
      missingDatabase = true;
      openRequest.transaction?.abort();
    };
    openRequest.onerror = () => reject(new Error(
      missingDatabase ? "Extension lifecycle database is missing" : "Extension lifecycle database could not be opened",
    ));
    openRequest.onsuccess = () => {
      const database = openRequest.result;
      if (!database.objectStoreNames.contains("lifecycle")) {
        database.close();
        reject(new Error("Extension lifecycle store is missing"));
        return;
      }
      const transaction = database.transaction("lifecycle", "readonly");
      const stateRequest = transaction.objectStore("lifecycle").get("state");
      stateRequest.onerror = () => reject(new Error("Extension lifecycle state could not be read"));
      stateRequest.onsuccess = () => {
        database.close();
        const state = stateRequest.result as { runtimeRevision?: unknown } | undefined;
        if (!state || typeof state.runtimeRevision !== "string") {
          reject(new Error("Extension lifecycle runtime revision is missing"));
          return;
        }
        resolve(state.runtimeRevision);
      };
    };
  });
}

export type BrowserEvaluateCallbackSerializationHealth = {
  name: string;
  ok: boolean;
  error?: string;
};

type BrowserEvaluateCallback = (...args: never[]) => unknown;
type BrowserEvaluateCallbackSourceReader = (callback: BrowserEvaluateCallback) => string;

const REGISTRATION_BROWSER_EVALUATE_CALLBACKS = [
  {
    name: "readLifecycleRuntimeRevisionInWorker",
    callback: readLifecycleRuntimeRevisionInWorker,
  },
  {
    name: "inspectManagedExtensionInBrowser",
    callback: inspectManagedExtensionInBrowser,
  },
  {
    name: "setManagedExtensionEnabledInBrowser",
    callback: setManagedExtensionEnabledInBrowser,
  },
] satisfies ReadonlyArray<{
  name: string;
  callback: BrowserEvaluateCallback;
}>;

/** @internal Release-smoke projection for the exact callbacks passed to browser evaluate APIs. */
export function browserEvaluateCallbackSerializationHealth(
  readSource: BrowserEvaluateCallbackSourceReader = (callback) => Function.prototype.toString.call(callback),
): BrowserEvaluateCallbackSerializationHealth[] {
  return REGISTRATION_BROWSER_EVALUATE_CALLBACKS.map(({ name, callback }) => {
    try {
      const source = readSource(callback);
      new Function(`(${source})`);
      return { name, ok: true };
    } catch (error) {
      return {
        name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

async function loadCloakBrowser(): Promise<CloakBrowserModule> {
  return await import("cloakbrowser");
}

function exposesRemoteDebugging(profile: BrowserProfile): boolean {
  return profile.runtime.extraArgs.some((arg) => /^--remote-debugging-(port|address|socket-name)(=|$)/.test(arg.trim()));
}

function createLaunchInterruption(): LaunchInterruption {
  let settled = false;
  let resolvePromise!: () => void;
  const listeners = new Set<() => void>();
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    get interrupted() {
      return settled;
    },
    onInterrupt: (listener) => {
      if (settled) {
        listener();
        return () => undefined;
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resolve: () => {
      if (settled) return;
      settled = true;
      resolvePromise();
      const pending = [...listeners];
      listeners.clear();
      for (const listener of pending) listener();
    },
  };
}

function idempotentAsync(work: () => Promise<void>): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => {
    if (!promise) {
      const current = Promise.resolve().then(work);
      promise = current;
      void current.catch(() => {
        // Concurrent callers share one close attempt. A successful close remains idempotent forever,
        // while a rejected attempt is not proof of process exit and a later explicit Stop may retry it.
        if (promise === current) promise = undefined;
      });
    }
    return promise;
  };
}

function formalLaunchTimeoutError(operation: string): Error {
  return Object.assign(new Error(`Browser formal launch timed out during ${operation}`), {
    status: 504,
    code: "BROWSER_LAUNCH_TIMEOUT",
    operation,
  });
}

function browserLaunchCancelledBeforeCreation(): Error {
  return Object.assign(new Error("Browser launch request was cancelled before process creation"), {
    status: 409,
    code: "BROWSER_LAUNCH_CANCELLED",
  });
}

function launchRequestCancellationKey(profileId: string, launchRequestId: string): string {
  return JSON.stringify([profileId, launchRequestId]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The host OS in the vocabulary the shared profile model uses. Like `hostDiagnostics`, this reads
 * `process.platform` at call time so a preflight reflects the machine serving it.
 */
function hostRuntimePlatform(): RuntimePlatform {
  const platform = process.platform;
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

function attachSecondaryCleanupDiagnostic(primary: unknown, event: string, cleanupError: unknown): void {
  if ((typeof primary !== "object" && typeof primary !== "function") || primary === null) return;
  try {
    const target = primary as ErrorWithSecondaryCleanupDiagnostics;
    target.secondaryCleanupDiagnostics = [
      ...(target.secondaryCleanupDiagnostics ?? []),
      { event, detail: errorMessage(cleanupError) },
    ];
  } catch {
    // A frozen/non-extensible primary error still remains the authoritative failure.
  }
}

function recordSecondaryCleanupDiagnostics(session: RunningSession, error: unknown): void {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return;
  for (const diagnostic of (error as ErrorWithSecondaryCleanupDiagnostics).secondaryCleanupDiagnostics ?? []) {
    pushSessionEvent(session, "error", diagnostic.event, diagnostic.detail);
  }
}

// Resolves true when the work finished inside the budget, false when the budget ran out. The work is not
// cancelled: a close that is merely slow still lands, and its disconnect handler still clears the
// session. The extra catch is what stops that late outcome from surfacing as an unhandled rejection once
// the race has already been decided against it.
async function raceTimeout(work: Promise<unknown>, ms: number): Promise<boolean> {
  const finished = work.then(() => true);
  finished.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      finished,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function publicSession(session: RunningSession): SessionSummary {
  return {
    profileId: session.profileId,
    status: session.status,
    startedAt: session.startedAt,
    stoppedAt: session.stoppedAt,
    pageUrl: readPageUrl(session) ?? session.pageUrl,
    lastError: session.lastError,
    closeUnconfirmed: session.closeUnconfirmed,
    launch: session.launch,
    events: session.events,
  };
}

// 0.5.4 wraps every public method of the browser, context and page — the synchronous `pages()` and `url()`
// this read is built from included — so a post-handshake licence denial makes it throw, and keeps throwing:
// the wrapper remembers the observed denial for the rest of the launch. `publicSession` feeds
// `listSessions()`, so one denied session would 500 the whole session list and take every healthy session
// down with it. The browser exits on its own a moment later and `watchExternalClose` closes the record; this
// read only has to stop being the thing that breaks. Falling back to the last known URL beats inventing one.
function readPageUrl(session: RunningSession): string | undefined {
  try {
    return session.runtime?.pageUrl();
  } catch {
    return undefined;
  }
}

function pushSessionEvent(session: RunningSession, level: SessionEvent["level"], message: string, detail?: string): void {
  const event: SessionEvent = {
    at: new Date().toISOString(),
    level,
    message,
    detail,
  };
  session.events = [...(session.events ?? []), event].slice(-40);
}

// Upstream maps in-browser licence exit codes to CloakBrowserLicenseError. Since 0.5.10 it also aborts
// before launch with a plain Error when a configured key is invalid or cannot be validated. Both are the
// same operator action in CBPanel, so they gain one code that points at the core settings. An over-cap
// seat is the exception: the key is fine, so the remedy is freeing a session rather than editing one.
const SESSION_LIMIT_DENIAL_RE = /session limit reached|exitCode=76\b|Code:\s*76\b/;
const LICENSE_UNREACHABLE_RE = /couldn't verify your license|process did exit:\s*exitCode=78\b|Failed to launch the browser process:\s*Code:\s*78\b|exited with (?:exit )?code 78\b/i;

async function licenseDenialError(error: unknown): Promise<unknown> {
  if (!(await isLicenseDenial(error))) return error;
  const code = SESSION_LIMIT_DENIAL_RE.test((error as Error).message)
    ? "BROWSER_CORE_LICENSE_SESSION_LIMIT"
    : LICENSE_UNREACHABLE_RE.test((error as Error).message)
      ? "BROWSER_CORE_LICENSE_UNREACHABLE"
    : "BROWSER_CORE_LICENSE_DENIED";
  return Object.assign(error as Error, { status: 409, code });
}

async function isLicenseDenial(error: unknown): Promise<boolean> {
  if (!(error instanceof Error)) return false;
  if (
    error.message.startsWith("CloakBrowser Pro: license key is invalid or expired")
    || error.message.startsWith("CloakBrowser Pro: license could not be validated")
  ) {
    return true;
  }
  try {
    const { CloakBrowserLicenseError, licenseErrorFrom } = await import("cloakbrowser");
    // 0.7.1 exposes upstream's own classifier, which also maps an exit code the driver left in the error
    // text to the readable licence reason. The instanceof check alone only covers errors the wrapper threw.
    return error instanceof CloakBrowserLicenseError || licenseErrorFrom(error) !== null;
  } catch {
    return false;
  }
}

/**
 * 0.7.1 records a Pro denial in the launch's status file, and `licenseDenial()` reads it back without a
 * browser call — by the time the browser exits, every call that could have thrown the denial is gone.
 * Best-effort: an absent file or a failing reader means "no denial", never a second error to report.
 */
export function licenseDenialMessage(read: LicenseDenialReader | undefined): string | undefined {
  try {
    return read?.()?.message || undefined;
  } catch {
    return undefined;
  }
}

// The operation names the panel already uses, in the language of the launch errors around it.
function coreOperationText(operation: string): string {
  if (operation === "install") return "安装";
  if (operation === "update") return "更新";
  if (operation === "import-zip") return "导入";
  if (operation === "clear-cache") return "清理缓存";
  return "执行操作";
}

function describeXrayLaunchProxy(handle: SessionXrayHandle): string {
  const chain = handle.preProxy ? `${handle.preProxy} → ${handle.upstream}` : handle.upstream;
  return `${chain} · Xray socks5://127.0.0.1:${handle.port}`;
}

function proxyCheckLaunchError(check: NetworkCheckResult): Error {
  return Object.assign(new Error(`代理出口检测失败，已阻止启动：${formatNetworkCheckDetail(check)}`), {
    status: 409,
    code: "PROXY_CHECK_FAILED",
  });
}

export function formatNetworkCheckDetail(check: NetworkCheckResult, locale = "zh-CN"): string {
  if (!check.ok) return check.error ?? "出口检查失败";
  return networkCheckSummaryText(check, {
    emptyText: "出口检查通过",
    locale,
    separator: " / ",
  });
}

// launchContext() returns a context without pages, and Playwright's non-persistent launch uses
// --no-startup-window: without an explicit page the browser stays invisible even when headed.
export async function getOrCreatePlaywrightPage(context: Pick<BrowserContext, "pages" | "newPage">) {
  return selectSafeStartPage(context.pages()) ?? (await context.newPage());
}

/**
 * Every caller-side init script the panel installs after a launch: the watermark and the voices
 * shaping. An empty entry means its feature is off, and the caller must then not touch the injection
 * API at all — even an empty init script is an observable surface. The order matches the generated
 * launch snippet, which mirrors these calls one for one. `identity` is `launchedIdentity()`.
 *
 * Exported for tests: the injection decision is asserted without a CloakBrowser binary, which the
 * launcher method itself needs (see `applyPlaywrightInitScripts`).
 */
export function initScriptsForProfile(profile: BrowserProfile, identity: string): string[] {
  return [
    buildWatermarkScript(profile.name, profile.runtime.watermark),
    buildVoicesScript(
      voicesSeed(identity, profile.id),
      profile.fingerprint.locale,
      profile.runtime.voiceSubset === true,
    ),
  ].filter(Boolean);
}

/**
 * Installs this profile's init scripts on a Playwright context, which covers every page the context
 * creates, including later tabs and popups.
 *
 * Exported for tests: each launcher method calls this once, but driving a launcher method needs the
 * real cloakbrowser module and a Chromium binary, so the injected scripts and the zero-injection case
 * are asserted on this unit instead. What remains uncovered is each call site itself — that the
 * launcher still calls this function — which `tsc` narrows to a signature check, not a call check.
 */
export async function applyPlaywrightInitScripts(
  context: Pick<BrowserContext, "addInitScript">,
  profile: BrowserProfile,
  identity: string,
): Promise<void> {
  for (const script of initScriptsForProfile(profile, identity)) await context.addInitScript(script);
}

function selectSafeStartPage<Page extends { url: () => string }>(pages: Page[]): Page | undefined {
  const urls = pages.map((page) => ({ page, url: safePageUrl(page) }));
  return urls.find(({ url }) => url === "about:blank")?.page
    ?? urls.find(({ url }) => isSafeStartPageUrl(url))?.page;
}

function safePageUrl(page: { url: () => string }): string | undefined {
  try {
    return page.url();
  } catch {
    return undefined;
  }
}

function isSafeStartPageUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol !== "chrome-extension:" && parsed.protocol !== "chrome-error:";
  } catch {
    return false;
  }
}

export async function gotoStartUrl(
  page: { goto: (url: string, options?: GotoOptions) => Promise<unknown> } | undefined,
  startUrl: string,
): Promise<string | undefined> {
  if (!startUrl || !page) return undefined;
  try {
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return undefined;
  } catch (error) {
    // Since 0.5.4 a licence denial that resolves after the CDP handshake — an over-cap seat is the case
    // upstream built this for — surfaces on the first page call, and this goto is usually it. The binary is
    // already on its way out, so degrading that to a start-page warning would report a running session over
    // a browser being killed, and bury the one thing the operator can act on. Every other failure is still a
    // warning: a start page that will not load is not a launch that failed.
    if (await isLicenseDenial(error)) throw error;
    return `启动成功，但起始页加载失败：${(error as Error).message}`;
  }
}

async function probeWritableDirectory(directory: string): Promise<{ ok: boolean; existed: boolean; detail?: string }> {
  const probePath = path.join(directory, `.cbpanel-preflight-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  const existed = await pathExists(directory);
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(probePath, "ok", "utf8");
    await fs.unlink(probePath);
    if (!existed) {
      try {
        await fs.rmdir(directory);
      } catch {
        // Keep real user data if anything else appeared while probing.
      }
    }
    return { ok: true, existed };
  } catch (error) {
    try {
      await fs.rm(probePath, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    return { ok: false, existed, detail: (error as Error).message };
  }
}

async function pathExists(inputPath: string): Promise<boolean> {
  try {
    await fs.access(inputPath);
    return true;
  } catch {
    return false;
  }
}
