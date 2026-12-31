import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";
import type {
  XrayEngineInstance,
  XrayEngineOperationPhase,
  XrayEngineOperationType,
  XrayEngineStatus,
  XrayUpdateCheck,
} from "../../src/shared/entities";
import { XRAY_CORE_GITHUB_RELEASE_BASE_URL, rewriteGithubDownloadUrl } from "../../src/shared/githubMirror";
import { type ProxySettings, proxyRequiresXray } from "../../src/shared/profile";
import type { AppSettings, AppSettingsPatch } from "../../src/shared/settings";
import {
  XRAY_CERTIFICATE_FAILURE_MESSAGE,
  XRAY_INSECURE_IGNORED_MESSAGE,
  XRAY_MAIN_OUTBOUND_TAG,
  XRAY_PRE_OUTBOUND_TAG,
  type XrayConfig,
  buildXrayConfig,
  deriveUtlsFingerprint,
  maskXrayShareLink,
  xrayOutboundFromProxy,
  xrayUnsupportedMessage,
} from "../../src/shared/xray";
import { XrayInstanceFiles, type XrayInstanceFileSet } from "./xrayInstanceFiles";
import { allocateLocalProxyPort, isLocalPortListening, isXrayLocalBindFailure, sleep, waitForLocalPortReady } from "./xrayLocalPort";

const XRAY_RELEASES_API_URL = "https://api.github.com/repos/XTLS/Xray-core/releases/latest";
const XRAY_OS_TOKENS: Record<string, string> = { darwin: "macos", linux: "linux", win32: "windows" };
const XRAY_ARCH_TOKENS: Record<string, string> = { arm64: "arm64-v8a", x64: "64", ia32: "32" };
// The inbound is usually up within a few hundred milliseconds; the budget is for a cold disk.
const PORT_READY_TIMEOUT_MS = 4_000;
// An open port counts as the engine's own once it logs its start or, where the level hides that line,
// once it has survived this long: one that lost the port to another program exits within about 100 ms.
const ENGINE_SETTLE_MS = 300;
const ENGINE_STARTED_LOG_TIMEOUT_MS = 1_500;
const MAX_BIND_ATTEMPTS = 3;
const MAX_AUTO_RESTARTS = 3;
const STOP_GRACE_MS = 2_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const LOG_TAIL_LIMIT = 8_000;
const VERSION_PROBE_TIMEOUT_MS = 5_000;
const DIGEST_TIMEOUT_MS = 30_000;

export type XrayStartRequest = {
  /** The session (profile id) or check that owns the process; one process per owner. */
  ownerId: string;
  proxy: ProxySettings;
  signal?: AbortSignal;
  /** The front proxy, already resolved by the caller from the library. */
  preProxy?: ProxySettings;
  /** Session-log hook for lifecycle events (started, restarted, gave up). */
  onEvent?: (level: "info" | "warn" | "error", message: string, detail?: string) => void;
};

export type XrayInstanceHandle = {
  port: number;
  /** `socks5://127.0.0.1:<port>` — the URL CloakBrowser and the exit check are pointed at. */
  localProxyUrl: string;
  upstream: string;
  preProxy?: string;
  stop: () => Promise<void>;
};

export type XrayServiceOptions = {
  dataDir: string;
  readSettings: () => Promise<AppSettings>;
  saveSettings?: (patch: AppSettingsPatch) => Promise<AppSettings>;
  fetchImpl?: typeof fetch;
  /** The GitHub mirror prefix the network settings resolve to, or undefined for a direct download. */
  resolveMirrorPrefix?: () => Promise<string | undefined>;
  /** Seams for tests: spawn the engine and probe its version through something other than the real binary. */
  spawnImpl?: typeof spawn;
  execFileImpl?: typeof execFile;
  platform?: NodeJS.Platform;
  arch?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

type ManagedInstance = {
  ownerId: string;
  port: number;
  reservedPort?: number;
  files?: XrayInstanceFileSet;
  config?: XrayConfig;
  upstream: string;
  preProxy?: string;
  startedAt: string;
  restarts: number;
  child?: ChildProcess;
  /** Resolves once the current child's output has been read to the end. */
  outputClosed?: Promise<void>;
  stopping: boolean;
  stopPromise?: Promise<void>;
  /** Settles, without rejecting, when the start that created this instance is over. */
  startSettled?: Promise<void>;
  logTail: string;
  /** A node of this instance asked for a skipped certificate verification it does not get. */
  insecureIgnored?: boolean;
  certificateReported?: boolean;
  onEvent?: XrayStartRequest["onEvent"];
  restartPromise?: Promise<void>;
};

/**
 * Owns the Xray-core binary and every Xray process the panel runs. Each browser session that needs
 * the engine gets its own process on its own loopback SOCKS port, so sessions cannot see or break
 * each other's proxy, and a process that dies under a running browser is restarted on the same
 * port so the browser's proxy setting stays valid — the recovery loop GeekezBrowser runs.
 */
export class XrayService {
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: typeof spawn;
  private readonly execFileImpl: typeof execFile;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  /** The current instance per owner. An owner can be replaced while its old instance is still going away, so compare before deleting. */
  private readonly instances = new Map<string, ManagedInstance>();
  /** Every live process, tracked or not: the exit hook must not miss one that is between owners. */
  private readonly children = new Set<ChildProcess>();
  /** Ports of all instances, including one whose engine is down between a crash and its restart. */
  private readonly reservedPorts = new Set<number>();
  private readonly files: XrayInstanceFiles;
  private sweeping?: Promise<void>;
  private operation?: {
    type: XrayEngineOperationType;
    startedAt: string;
    abort: AbortController;
    phase: XrayEngineOperationPhase;
    receivedBytes?: number;
    totalBytes?: number;
    bytesPerSecond?: number;
    downloadedAt?: number;
  };
  private lastError?: string;
  private versionCache?: { binaryPath: string; mtimeMs: number; version?: string };
  private exitHookInstalled = false;

  constructor(private readonly options: XrayServiceOptions) {
    this.files = new XrayInstanceFiles(path.join(options.dataDir, "xray", "instances"));
    // Captured here on purpose: launches patch the global fetch to route GitHub through the mirror, and
    // the digest has to come from GitHub itself.
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.execFileImpl = options.execFileImpl ?? execFile;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
  }

  // ---------------------------------------------------------------------------------------------
  // Binary
  // ---------------------------------------------------------------------------------------------

  /** `data/xray/bin/<platform>-<arch>`: one directory per target so a copied data directory never runs the wrong build. */
  managedBinaryDir(): string {
    return path.join(this.options.dataDir, "xray", "bin", `${this.platform}-${this.arch}`);
  }

  managedBinaryPath(): string {
    return path.join(this.managedBinaryDir(), this.binaryFileName());
  }

  releaseAssetName(): string | undefined {
    const osToken = XRAY_OS_TOKENS[this.platform];
    const archToken = this.platform === "linux" && this.arch === "arm" ? "arm32-v7a" : XRAY_ARCH_TOKENS[this.arch];
    return osToken && archToken ? `Xray-${osToken}-${archToken}.zip` : undefined;
  }

  async resolveBinary(): Promise<{ binaryPath: string; source: XrayEngineStatus["source"]; binaryDir: string }> {
    const settings = await this.options.readSettings();
    const custom = settings.xray.customBinaryPath.trim();
    if (custom) {
      return {
        binaryPath: custom,
        binaryDir: path.dirname(custom),
        source: (await fileExists(custom)) ? "custom" : "missing",
      };
    }
    const managed = this.managedBinaryPath();
    return {
      binaryPath: managed,
      binaryDir: this.managedBinaryDir(),
      source: (await fileExists(managed)) ? "managed" : "missing",
    };
  }

  async readStatus(): Promise<XrayEngineStatus> {
    const settings = await this.options.readSettings();
    const binary = await this.resolveBinary();
    const installed = binary.source !== "missing";
    return {
      installed,
      source: binary.source,
      binaryPath: binary.binaryPath,
      binaryDir: binary.binaryDir,
      version: installed ? await this.readVersion(binary.binaryPath) : undefined,
      releaseAsset: this.releaseAssetName(),
      lastUpdateCheck: settings.xray.lastUpdateCheck,
      operation: this.operation
        ? {
          type: this.operation.type,
          startedAt: this.operation.startedAt,
          phase: this.operation.phase,
          progress: {
            receivedBytes: this.operation.receivedBytes,
            totalBytes: this.operation.totalBytes,
            bytesPerSecond: this.operation.bytesPerSecond,
          },
        }
        : undefined,
      instances: this.listInstances(),
      lastError: this.lastError,
    };
  }

  listInstances(): XrayEngineInstance[] {
    return [...this.instances.values()].map((instance) => ({
      ownerId: instance.ownerId,
      port: instance.port,
      pid: instance.child?.pid,
      startedAt: instance.startedAt,
      upstream: instance.upstream,
      preProxy: instance.preProxy,
      restarts: instance.restarts,
    }));
  }

  activeOperation(): XrayEngineOperationType | undefined {
    return this.operation?.type;
  }

  cancelOperation(): boolean {
    if (!this.operation) return false;
    this.operation.abort.abort(new Error("Xray engine operation cancelled by the operator."));
    return true;
  }

  async checkUpdate(): Promise<XrayUpdateCheck> {
    return this.runExclusively("check-update", async (signal) => {
      const binary = await this.resolveBinary();
      const currentVersion = binary.source === "missing" ? undefined : await this.readVersion(binary.binaryPath);
      let check: XrayUpdateCheck;
      try {
        const release = await this.fetchLatestRelease(signal);
        check = {
          checkedAt: new Date().toISOString(),
          currentVersion,
          latestVersion: release.version,
          updateAvailable: !currentVersion || compareVersions(release.version, currentVersion) > 0,
          downloadUrl: release.downloadUrl,
        };
      } catch (error) {
        check = {
          checkedAt: new Date().toISOString(),
          currentVersion,
          updateAvailable: false,
          error: (error as Error).message,
        };
      }
      await this.options.saveSettings?.({ xray: { lastUpdateCheck: check } });
      return check;
    });
  }

  /**
   * Downloads the latest release for this platform into the managed directory. An update is the
   * same operation; the archive replaces whatever build is there. Refused while an engine process is
   * running, because on Windows the running binary cannot be overwritten and elsewhere a swap under a
   * live process is a restart waiting to fail.
   */
  async install(): Promise<XrayEngineStatus> {
    if (this.instances.size > 0) {
      throw Object.assign(new Error("Xray 引擎正在被会话使用；请先停止使用该引擎的会话再安装或更新。"), {
        status: 409,
        code: "XRAY_INSTANCES_RUNNING",
      });
    }
    const assetName = this.releaseAssetName();
    if (!assetName) {
      throw Object.assign(new Error(`Xray-core 没有适用于 ${this.platform}-${this.arch} 的发行包。`), {
        status: 400,
        code: "XRAY_UNSUPPORTED_PLATFORM",
      });
    }
    await this.runExclusively("install", async (signal) => {
      this.setOperationPhase("checking");
      const release = await this.fetchLatestRelease(signal);
      const expectedDigest = release.digest ?? await this.fetchOfficialDigest(release.digestUrl, signal);
      this.log("info", `Downloading Xray-core ${release.version} (${assetName})`);
      this.setOperationPhase("downloading");
      const archive = await this.download(release.downloadUrl, signal);
      this.setOperationPhase("verifying");
      const actual = createHash("sha256").update(archive).digest("hex");
      if (actual !== expectedDigest) {
        throw Object.assign(new Error(`Xray-core 下载包校验失败：SHA-256 不匹配。`), { status: 502, code: "XRAY_CHECKSUM_MISMATCH" });
      }
      this.setOperationPhase("installing");
      await this.installArchive(archive);
      this.versionCache = undefined;
      const version = await this.readVersion(this.managedBinaryPath());
      await this.options.saveSettings?.({
        xray: {
          lastUpdateCheck: {
            checkedAt: new Date().toISOString(),
            currentVersion: version,
            latestVersion: release.version,
            updateAvailable: false,
            downloadUrl: release.downloadUrl,
          },
        },
      });
      this.log("info", `Xray-core ${version ?? release.version} installed at ${this.managedBinaryPath()}`);
    });
    return this.readStatus();
  }

  // ---------------------------------------------------------------------------------------------
  // Instances
  // ---------------------------------------------------------------------------------------------

  isRequired(proxy: ProxySettings): boolean {
    return proxyRequiresXray(proxy);
  }

  async start(request: XrayStartRequest): Promise<XrayInstanceHandle> {
    return this.handleFor(await this.startInstance(request));
  }

  /**
   * The instance is registered before the first await, so a stop or a newer start for the same owner
   * always finds it, wherever this one has got to; from then on every step first checks that it has
   * not been stopped.
   */
  private async startInstance(request: XrayStartRequest, options: { temporary?: boolean } = {}): Promise<ManagedInstance> {
    request.signal?.throwIfAborted();
    const previous = this.instances.get(request.ownerId);
    const instance: ManagedInstance = {
      ownerId: request.ownerId,
      port: 0,
      upstream: maskUpstream(request.proxy),
      preProxy: request.preProxy ? maskUpstream(request.preProxy) : undefined,
      startedAt: new Date().toISOString(),
      restarts: 0,
      stopping: false,
      logTail: "",
      onEvent: request.onEvent,
    };
    this.instances.set(request.ownerId, instance);
    const cancel = () => void this.stopInstance(instance);
    request.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const starting = (async () => {
        if (previous) {
          await this.stopInstance(previous);
          await previous.startSettled;
        }
        await this.launchInstance(instance, request, options);
      })();
      instance.startSettled = starting.catch(() => undefined);
      await starting;
      return instance;
    } catch (error) {
      await this.stopInstance(instance);
      // The stop may have run before these existed.
      await instance.files?.dispose();
      this.releasePort(instance);
      request.signal?.throwIfAborted();
      throw error;
    } finally {
      request.signal?.removeEventListener("abort", cancel);
    }
  }

  private async launchInstance(
    instance: ManagedInstance,
    request: XrayStartRequest,
    options: { temporary?: boolean },
  ): Promise<void> {
    const binary = await this.resolveBinary();
    if (binary.source === "missing") {
      throw Object.assign(new Error("Xray 引擎未安装；该代理需要 Xray-core 中转，请先在设置中安装 Xray 引擎。"), {
        status: 409,
        code: "XRAY_ENGINE_MISSING",
      });
    }
    const settings = await this.options.readSettings();
    const main = xrayOutboundFromProxy(request.proxy, XRAY_MAIN_OUTBOUND_TAG);
    const pre = request.preProxy ? xrayOutboundFromProxy(request.preProxy, XRAY_PRE_OUTBOUND_TAG) : undefined;
    // The engine would refuse the whole config.
    for (const node of [main, pre]) {
      if (!node?.summary.unsupported) continue;
      throw Object.assign(new Error(`${node === pre ? "前置代理：" : ""}${xrayUnsupportedMessage(node.summary.unsupported)}`), {
        status: 400,
        code: "XRAY_NODE_UNSUPPORTED",
      });
    }
    for (const node of [main, pre]) {
      if (!node?.summary.insecureIgnored) continue;
      instance.insecureIgnored = true;
      request.onEvent?.("warn", "Xray 节点参数提示", `${node === pre ? "前置代理：" : ""}${XRAY_INSECURE_IGNORED_MESSAGE}`);
    }
    // A link can parse and still carry something the engine will not honour (an unsupported plugin, an
    // unknown parameter); the session log is where the operator can see that before blaming the node.
    for (const warning of [...main.summary.warnings, ...(pre?.summary.warnings ?? [])]) {
      request.onEvent?.("warn", "Xray 节点参数提示", warning);
    }
    // A proxy's own uTLS choice wins over the global setting; an empty one inherits it. Each outbound
    // resolves separately because the main node and the front proxy are different TLS hops.
    const globalUtls = settings.xray.utlsFingerprint;
    const utlsFingerprint = {
      main: deriveUtlsFingerprint(request.proxy.utlsFingerprint || globalUtls),
      pre: request.preProxy
        ? deriveUtlsFingerprint(request.preProxy.utlsFingerprint || globalUtls)
        : undefined,
    };
    await this.sweeping;
    assertNotStopped(instance);
    try {
      instance.files = await this.files.open(instance.ownerId, options);
      let lastFailure = "";
      for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS; attempt += 1) {
        assertNotStopped(instance);
        this.releasePort(instance);
        instance.port = instance.reservedPort = await allocateLocalProxyPort({ reserved: this.reservedPorts });
        instance.config = buildXrayConfig({
          localPort: instance.port,
          main: main.outbound,
          pre: pre?.outbound,
          ipStrategy: request.proxy.ipStrategy,
          utlsFingerprint,
          // Below "info" the engine keeps a refused certificate to itself, and the check could not name it.
          logLevel: options.temporary && instance.insecureIgnored && settings.xray.logLevel !== "debug" ? "info" : settings.xray.logLevel,
        });
        const result = await this.runEngine(instance, binary);
        assertNotStopped(instance);
        if (result.child) {
          this.attachExitRecovery(instance, result.child);
          request.onEvent?.(
            "info",
            "Xray 引擎已启动",
            `${instance.preProxy ? `${instance.preProxy} → ` : ""}${instance.upstream} ← socks5://127.0.0.1:${instance.port}`,
          );
          return;
        }
        lastFailure = result.failure;
        if (attempt < MAX_BIND_ATTEMPTS && (result.portTaken || isXrayLocalBindFailure(instance.logTail, instance.port))) {
          this.log("warn", `Xray local port ${instance.port} could not be bound; retrying on another port.`);
          await sleep(150);
          continue;
        }
        break;
      }
      throw Object.assign(new Error(`Xray 引擎启动失败：${lastFailure}${logSummary(instance.logTail)}`), {
        status: 502,
        code: "XRAY_STARTUP_FAILED",
      });
    } catch (error) {
      if (!instance.stopping) this.lastError = (error as Error).message;
      throw error;
    }
  }

  /**
   * One process on the instance's port, up to the point where the port is known to be its own. A
   * listener there proves nothing by itself: another program can hold the port, in which case the
   * engine is about to exit and the browser would be handed to a stranger's proxy.
   */
  private async runEngine(
    instance: ManagedInstance,
    binary: { binaryPath: string; binaryDir: string },
  ): Promise<{ child: ChildProcess } | { child?: undefined; failure: string; portTaken?: boolean }> {
    if (await isLocalPortListening(instance.port)) {
      return { failure: `local port ${instance.port} is already in use by another program`, portTaken: true };
    }
    const files = instance.files!;
    try {
      await files.writeConfig(instance.config);
      if (instance.stopping) return { failure: "stopped" };
      instance.logTail = "";
      const child = this.spawnEngine(binary.binaryPath, binary.binaryDir, instance, files);
      const alive = () => !instance.stopping && child.exitCode === null && child.signalCode === null;
      if (await waitForLocalPortReady(instance.port, PORT_READY_TIMEOUT_MS, { stillAlive: alive })) {
        const loglevel = instance.config?.log.loglevel;
        const settled = Date.now() + (loglevel === "none" || loglevel === "error" ? ENGINE_SETTLE_MS : ENGINE_STARTED_LOG_TIMEOUT_MS);
        while (alive() && Date.now() < settled && !/\bXray \S+ started\b/.test(instance.logTail)) await sleep(20);
        if (alive()) return { child };
      }
      const failure = child.exitCode !== null
        ? `xray exited before the inbound was ready (code ${child.exitCode})`
        : `local SOCKS port ${instance.port} not ready within ${PORT_READY_TIMEOUT_MS}ms`;
      await killProcess(child);
      // The reason is in the last lines, which can arrive after the exit itself.
      await Promise.race([instance.outputClosed, sleep(300)]);
      return { failure };
    } finally {
      // The engine reads its config once, at start; the credentials do not stay behind.
      await files.removeConfig();
    }
  }

  async stop(ownerId: string): Promise<void> {
    const instance = this.instances.get(ownerId);
    if (instance) await this.stopInstance(instance);
  }

  private stopInstance(instance: ManagedInstance): Promise<void> {
    instance.stopping = true;
    if (this.instances.get(instance.ownerId) === instance) this.instances.delete(instance.ownerId);
    instance.stopPromise ??= (async () => {
      await instance.restartPromise?.catch(() => undefined);
      if (instance.child) await killProcess(instance.child);
      instance.child = undefined;
      this.releasePort(instance);
      await instance.files?.dispose();
    })();
    return instance.stopPromise;
  }

  private releasePort(instance: ManagedInstance): void {
    if (instance.reservedPort !== undefined) this.reservedPorts.delete(instance.reservedPort);
    instance.reservedPort = undefined;
  }

  /** What a finished engine left on disk for this owner; a running one is left alone. */
  async removeInstanceData(ownerId: string): Promise<void> {
    if (!this.instances.has(ownerId)) await this.files.remove(ownerId);
  }

  /** Clears what earlier runs left behind. Engines started meanwhile wait for it. */
  sweepInstanceData(): Promise<void> {
    this.sweeping ??= this.files.sweep(this.instances.keys()).finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.instances.values()].map((instance) => this.stopInstance(instance)));
  }

  /**
   * A short-lived engine for an exit check: start, hand the local URL to the probe, always stop. A
   * probe that fails through the engine gets the engine's own last complaint appended — "no such
   * host", "connection refused", a rejected handshake — because from the probe's side every one of
   * those looks like the same closed socket.
   */
  async withTemporaryProxy<T>(
    request: Omit<XrayStartRequest, "ownerId">,
    work: (localProxyUrl: string) => Promise<T>,
  ): Promise<T> {
    const ownerId = `check:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const instance = await this.startInstance({ ...request, ownerId }, { temporary: true });
    try {
      request.signal?.throwIfAborted();
      return await work(this.handleFor(instance).localProxyUrl);
    } catch (error) {
      request.signal?.throwIfAborted();
      const hint = engineLogHint(instance.logTail);
      if (hint && error instanceof Error && !error.message.includes(hint)) {
        error.message = `${error.message} Xray：${hint}`;
      }
      if (error instanceof Error && certificateRefused(instance)) error.message = `${error.message} ${XRAY_CERTIFICATE_FAILURE_MESSAGE}`;
      throw error;
    } finally {
      await this.stopInstance(instance);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private handleFor(instance: ManagedInstance): XrayInstanceHandle {
    return {
      port: instance.port,
      localProxyUrl: `socks5://127.0.0.1:${instance.port}`,
      upstream: instance.upstream,
      preProxy: instance.preProxy,
      stop: () => this.stopInstance(instance),
    };
  }

  private spawnEngine(binaryPath: string, binaryDir: string, instance: ManagedInstance, files: XrayInstanceFileSet): ChildProcess {
    const child = this.spawnImpl(binaryPath, ["run", "-c", files.configPath], {
      cwd: binaryDir,
      env: { ...process.env, XRAY_LOCATION_ASSET: binaryDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    instance.child = child;
    this.installExitHook();
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));
    instance.outputClosed = new Promise((resolve) => child.once("close", () => resolve()));
    const collect = (chunk: Buffer | string) => {
      const text = chunk.toString();
      if (instance.child === child) {
        instance.logTail = `${instance.logTail}${text}`.slice(-LOG_TAIL_LIMIT);
        if (!instance.certificateReported && certificateRefused(instance)) {
          instance.certificateReported = true;
          instance.onEvent?.("warn", "Xray 节点证书校验失败", XRAY_CERTIFICATE_FAILURE_MESSAGE);
        }
      }
      files.appendLog(text);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => {
      if (child.pid === undefined) this.children.delete(child);
      instance.logTail = `${instance.logTail}\n[spawn error] ${error.message}`.slice(-LOG_TAIL_LIMIT);
    });
    return child;
  }

  private attachExitRecovery(instance: ManagedInstance, child: ChildProcess): void {
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (instance.stopping || instance.child !== child) return;
      instance.child = undefined;
      const reason = `code=${code ?? "none"} signal=${signal ?? "none"}`;
      instance.onEvent?.("warn", "Xray 引擎进程退出", reason);
      this.log("warn", `Xray engine for ${instance.ownerId} exited unexpectedly (${reason}).`);
      instance.restartPromise = this.restart(instance, reason).finally(() => {
        instance.restartPromise = undefined;
      });
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return;
    }
    child.once("exit", onExit);
  }

  /**
   * A process that dies under a running browser is restarted on the same port, up to a fixed budget.
   * This is not a preference: the browser's proxy setting points at that port, so a dead engine means
   * a dead session — recovery is the only behaviour that keeps a launch working.
   */
  private async restart(instance: ManagedInstance, reason: string): Promise<void> {
    if (instance.restarts >= MAX_AUTO_RESTARTS) {
      instance.onEvent?.("error", "Xray 引擎重启次数已达上限", `${MAX_AUTO_RESTARTS} 次后放弃；该会话的代理已失效。`);
      return;
    }
    await sleep(500);
    if (instance.stopping) return;
    const binary = await this.resolveBinary();
    if (binary.source === "missing") {
      instance.onEvent?.("error", "Xray 引擎无法重启", "二进制文件已不存在。");
      return;
    }
    instance.restarts += 1;
    // Nobody awaits a restart, so a config that cannot be written has to end up in the session log.
    const result = await this.runEngine(instance, binary)
      .catch((error: unknown) => ({ child: undefined, failure: (error as Error).message }));
    if (instance.stopping) {
      if (result.child) await killProcess(result.child);
      return;
    }
    if (result.child) {
      this.attachExitRecovery(instance, result.child);
      instance.onEvent?.("info", "Xray 引擎已恢复", `第 ${instance.restarts} 次重启（${reason}），端口 ${instance.port} 保持不变。`);
      return;
    }
    instance.onEvent?.("error", "Xray 引擎重启失败", `${result.failure}${logSummary(instance.logTail)}`);
    await this.restart(instance, reason);
  }

  private async runExclusively<T>(type: XrayEngineOperationType, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.operation) {
      throw Object.assign(new Error(`Xray 引擎正在执行 ${this.operation.type}，请稍后再试。`), {
        status: 409,
        code: "XRAY_OPERATION_IN_PROGRESS",
      });
    }
    const abort = new AbortController();
    this.operation = {
      type,
      startedAt: new Date().toISOString(),
      abort,
      phase: "checking",
    };
    const timeout = setTimeout(() => abort.abort(new Error("Xray engine operation timed out.")), DOWNLOAD_TIMEOUT_MS);
    try {
      const result = await run(abort.signal);
      if (type !== "check-update") this.lastError = undefined;
      return result;
    } catch (error) {
      this.lastError = (error as Error).message;
      throw abort.signal.aborted
        ? Object.assign(new Error("Xray 引擎操作已取消。"), { status: 409, code: "XRAY_OPERATION_CANCELLED" })
        : error;
    } finally {
      clearTimeout(timeout);
      this.operation = undefined;
    }
  }

  /** The phase the next status read reports, alongside the byte figures only the download phase has. */
  private setOperationPhase(phase: XrayEngineOperationPhase): void {
    if (!this.operation) return;
    this.operation.phase = phase;
  }

  /**
   * `digest` is set only when GitHub itself answered: the mirror that may stand in for the API also
   * serves the archive, and cannot vouch for it.
   */
  private async fetchLatestRelease(
    signal: AbortSignal,
  ): Promise<{ version: string; downloadUrl: string; digestUrl: string; digest?: string }> {
    const assetName = this.releaseAssetName();
    if (!assetName) {
      throw Object.assign(new Error(`Xray-core 没有适用于 ${this.platform}-${this.arch} 的发行包。`), {
        status: 400,
        code: "XRAY_UNSUPPORTED_PLATFORM",
      });
    }
    const prefix = await this.options.resolveMirrorPrefix?.().catch(() => undefined);
    const candidates = prefix ? [XRAY_RELEASES_API_URL, `${prefix}${XRAY_RELEASES_API_URL}`] : [XRAY_RELEASES_API_URL];
    let lastError: unknown;
    for (const url of candidates) {
      try {
        const response = await this.fetchImpl(url, {
          headers: { accept: "application/vnd.github+json", "user-agent": "CBPanel Xray Engine" },
          signal,
        });
        if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
        const release = await response.json() as { tag_name?: unknown; assets?: unknown };
        const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
        // Anchored: the tag becomes part of the URL the digest is read from, and it can come from a mirror.
        if (!/^v?\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z]+)*$/.test(tag)) throw new Error("GitHub release response has no usable tag_name");
        const downloadUrl = `${XRAY_CORE_GITHUB_RELEASE_BASE_URL}/${tag}/${assetName}`;
        return {
          version: tag.replace(/^v/, ""),
          downloadUrl: rewriteGithubDownloadUrl(downloadUrl, prefix)?.rewrittenUrl ?? downloadUrl,
          digestUrl: `${downloadUrl}.dgst`,
          digest: url === XRAY_RELEASES_API_URL ? releaseAssetDigest(release.assets, assetName) : undefined,
        };
      } catch (error) {
        lastError = error;
        if (signal.aborted) break;
      }
    }
    throw Object.assign(new Error(`无法获取 Xray-core 最新版本：${(lastError as Error)?.message ?? "unknown error"}`), {
      status: 502,
      code: "XRAY_RELEASE_LOOKUP_FAILED",
    });
  }

  private async download(url: string, signal: AbortSignal): Promise<Buffer> {
    const response = await this.fetchImpl(url, { headers: { "user-agent": "CBPanel Xray Engine" }, signal });
    if (!response.ok) throw Object.assign(new Error(`下载 Xray-core 失败：HTTP ${response.status}`), { status: 502 });
    const declared = Number(response.headers.get("content-length"));
    const totalBytes = Number.isFinite(declared) && declared > 0 ? declared : undefined;
    this.recordDownloadProgress(0, totalBytes);
    if (!response.body) return Buffer.from(await response.arrayBuffer());
    // Reading the stream here rather than through arrayBuffer() is what makes the rate observable:
    // the archive is a few tens of megabytes, so chunk counts are the only progress anyone sees.
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk as Uint8Array);
      chunks.push(bytes);
      received += bytes.byteLength;
      this.recordDownloadProgress(received, totalBytes);
    }
    return Buffer.concat(chunks);
  }

  /** A status read is what shows this, so the figures only exist while the operation does. */
  private recordDownloadProgress(receivedBytes: number, totalBytes: number | undefined): void {
    if (!this.operation) return;
    const now = Date.now();
    const last = this.operation.downloadedAt;
    if (last === undefined || now - last >= 250) {
      const previousReceived = this.operation.receivedBytes;
      const previousAt = this.operation.downloadedAt;
      if (previousReceived !== undefined && previousAt !== undefined && now > previousAt && receivedBytes > previousReceived) {
        this.operation.bytesPerSecond = Math.round(((receivedBytes - previousReceived) * 1000) / (now - previousAt));
      }
      this.operation.downloadedAt = now;
    }
    this.operation.receivedBytes = receivedBytes;
    this.operation.totalBytes = totalBytes;
  }

  /** The release's own `.dgst` file, read from GitHub and never through the mirror. */
  private async fetchOfficialDigest(url: string, signal: AbortSignal): Promise<string> {
    let detail: string;
    try {
      const response = await this.fetchImpl(url, {
        headers: { "user-agent": "CBPanel Xray Engine" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(DIGEST_TIMEOUT_MS)]),
      });
      const digest = response.ok ? parseSha256Digest(await response.text()) : undefined;
      if (digest) return digest.toLowerCase();
      detail = response.ok ? "校验文件中没有 SHA-256" : `HTTP ${response.status}`;
    } catch (error) {
      signal.throwIfAborted();
      detail = (error as Error).message;
    }
    throw Object.assign(
      new Error(
        `无法从 GitHub 官方获取 Xray-core 的 SHA-256 校验值（${detail}），已取消安装：加速镜像提供的校验值不可信。`
        + "请在能直连 api.github.com 或 github.com 时重试，或自行下载 Xray-core 后在设置中填写自定义 xray 路径。",
      ),
      { status: 502, code: "XRAY_DIGEST_UNAVAILABLE" },
    );
  }

  private async installArchive(archive: Buffer): Promise<void> {
    const entries = unzipSync(new Uint8Array(archive));
    const binaryName = this.binaryFileName();
    const wanted = new Set([binaryName, "geoip.dat", "geosite.dat", "LICENSE", "README.md"]);
    const binaryDir = this.managedBinaryDir();
    const staging = `${binaryDir}.staging-${Date.now().toString(36)}`;
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(staging, { recursive: true });
    let sawBinary = false;
    for (const [entryName, data] of Object.entries(entries)) {
      const baseName = path.posix.basename(entryName);
      if (entryName.endsWith("/") || !wanted.has(baseName)) continue;
      await fs.writeFile(path.join(staging, baseName), data);
      if (baseName === binaryName) sawBinary = true;
    }
    if (!sawBinary) {
      await fs.rm(staging, { recursive: true, force: true });
      throw Object.assign(new Error(`Xray-core 发行包中没有 ${binaryName}。`), { status: 502, code: "XRAY_ARCHIVE_INVALID" });
    }
    if (this.platform !== "win32") await fs.chmod(path.join(staging, binaryName), 0o755);
    const previous = `${binaryDir}.old-${Date.now().toString(36)}`;
    await fs.mkdir(path.dirname(binaryDir), { recursive: true });
    if (await fileExists(binaryDir)) await fs.rename(binaryDir, previous);
    try {
      await fs.rename(staging, binaryDir);
    } catch (error) {
      if (await fileExists(previous)) await fs.rename(previous, binaryDir).catch(() => undefined);
      throw error;
    }
    await fs.rm(previous, { recursive: true, force: true }).catch(() => undefined);
  }

  private async readVersion(binaryPath: string): Promise<string | undefined> {
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(binaryPath)).mtimeMs;
    } catch {
      return undefined;
    }
    if (this.versionCache && this.versionCache.binaryPath === binaryPath && this.versionCache.mtimeMs === mtimeMs) {
      return this.versionCache.version;
    }
    const version = await new Promise<string | undefined>((resolve) => {
      this.execFileImpl(
        binaryPath,
        ["version"],
        { timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true, cwd: path.dirname(binaryPath) },
        (error, stdout) => {
          if (error && !stdout) {
            resolve(undefined);
            return;
          }
          const match = String(stdout).match(/Xray\s+v?(\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.]+)?)/i);
          resolve(match ? match[1] : undefined);
        },
      );
    });
    this.versionCache = { binaryPath, mtimeMs, version };
    return version;
  }

  private binaryFileName(): string {
    return this.platform === "win32" ? "xray.exe" : "xray";
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    // A hard exit of the panel must not leave engines listening on loopback ports for ever; this is
    // the one thing that still runs when stopAll() never got the chance to.
    process.once("exit", () => {
      for (const child of this.children) {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }
    });
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    if (this.options.log) {
      this.options.log(level, message);
      return;
    }
    if (level === "error") console.error(`[xray] ${message}`);
    else if (level === "warn") console.warn(`[xray] ${message}`);
    else console.log(`[xray] ${message}`);
  }
}

/** Prefers the semantic version order Xray tags use; a non-numeric segment sorts as newer than nothing. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.replace(/^v/, "").split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = Number.isFinite(a[index]) ? a[index] : 0;
    const y = Number.isFinite(b[index]) ? b[index] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** Xray ships `<asset>.dgst` files with lines like `SHA2-256= <hex>`; any 64-hex value after a SHA-256 label counts. */
export function parseSha256Digest(text: string): string | undefined {
  const match = text.match(/SHA2?-?256\s*[=:]\s*([0-9a-fA-F]{64})/);
  return match ? match[1] : undefined;
}

/** The `sha256:<hex>` GitHub's API reports for one asset of a release. */
function releaseAssetDigest(assets: unknown, assetName: string): string | undefined {
  if (!Array.isArray(assets)) return undefined;
  const asset = (assets as Array<{ name?: unknown; digest?: unknown } | null>).find((item) => item?.name === assetName);
  const match = typeof asset?.digest === "string" ? asset.digest.match(/^sha256:([0-9a-f]{64})$/i) : null;
  return match?.[1].toLowerCase();
}

function assertNotStopped(instance: ManagedInstance): void {
  if (!instance.stopping) return;
  throw Object.assign(new Error("Xray 引擎启动已取消。"), { status: 409, code: "XRAY_START_CANCELLED" });
}

/** The engine refused a certificate that its node asked not to have verified. */
function certificateRefused(instance: ManagedInstance): boolean {
  return instance.insecureIgnored === true && /x509:|failed to verify certificate|peer cert is invalid/i.test(instance.logTail);
}

function maskUpstream(proxy: ProxySettings): string {
  if (proxy.scheme === "xray") return maskXrayShareLink(proxy.shareLink) || "xray://?";
  return `${proxy.scheme}://${proxy.host}:${proxy.port}`;
}

/** The last line of an engine log that explains a failure, without its timestamp and bracket noise. */
export function engineLogHint(logTail: string): string | undefined {
  const lines = logTail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const relevant = [...lines].reverse().find((line) => /failed|rejected|refused|no such host|timeout|unreachable|reset by peer|invalid/i.test(line));
  if (!relevant) return undefined;
  const cleaned = relevant
    .replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\s*/, "")
    .replace(/^\[[A-Za-z]+\]\s*/, "")
    .replace(/^from tcp:[^ ]+ accepted [^ ]+ \[[^\]]+\]\s*/, "")
    .trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
}

function logSummary(logTail: string): string {
  const lines = logTail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  // Xray appends the root cause after the config path and any intermediate errors. Trim each line first:
  // real stderr lines may carry leading whitespace or a timestamp prefix before the failure marker.
  const failure = [...lines].reverse().find((line) => line.includes("Failed to start:"));
  const marker = failure?.slice(failure.indexOf("Failed to start:"));
  const detail = marker?.replace(/^Failed to start: main: failed to load config files: \[.*?\] > /, "")
    ?? lines.slice(-3).join(" | ");
  return `；引擎日志：${detail.length > 600 ? `…${detail.slice(-599)}` : detail}`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function killProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    child.kill();
  } catch {
    return;
  }
  const graceful = await Promise.race([exited.then(() => true), sleep(STOP_GRACE_MS).then(() => false)]);
  if (graceful) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  await Promise.race([exited, sleep(STOP_GRACE_MS)]);
}
