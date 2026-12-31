import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import type { XrayEngineOperationPhase } from "../../src/shared/entities";
import { defaultProfile, type ProxySettings } from "../../src/shared/profile";
import { type AppSettings, type AppSettingsPatch, mergeSettings, normalizeSettings } from "../../src/shared/settings";
import { isLocalPortListening } from "./xrayLocalPort";
import { XrayService, compareVersions, engineLogHint, parseSha256Digest } from "./xrayService";
import { writeFakeXrayEngine, type FakeXrayEngine } from "../testing/fakeXrayEngine";

// Every service that spawned an engine keeps one exit hook, and each test makes its own service.
process.setMaxListeners(50);

const UUID = "b831381d-6324-4d53-ad4f-8cda48b30811";
const VLESS_LINK = `vless://${UUID}@node.example.com:443?security=reality&pbk=SbVKOEMjK0sIlbwg4akyBg5mL5KZwwB-ed4eEE7YnRc&sni=www.microsoft.com&type=tcp#Node`;

type Harness = {
  dataDir: string;
  engine: FakeXrayEngine;
  service: XrayService;
  settings: () => AppSettings;
  dispose: () => Promise<void>;
};

async function createHarness(patch: AppSettingsPatch = {}, options: { withBinary?: boolean } = {}): Promise<Harness> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-xray-"));
  const engine = await writeFakeXrayEngine(dataDir);
  let settings = normalizeSettings(mergeSettings(normalizeSettings(), patch));
  if (options.withBinary !== false) {
    settings = mergeSettings(settings, { xray: { customBinaryPath: engine.scriptPath } });
  }
  const service = new XrayService({
    dataDir,
    readSettings: async () => settings,
    saveSettings: async (nextPatch) => {
      settings = mergeSettings(settings, nextPatch);
      return settings;
    },
    spawnImpl: engine.spawnImpl,
    execFileImpl: engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  return {
    dataDir,
    engine,
    service,
    settings: () => settings,
    dispose: async () => {
      await service.stopAll();
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function xrayProxy(overrides: Partial<ProxySettings> = {}): ProxySettings {
  return { ...defaultProfile().proxy, enabled: true, scheme: "xray", shareLink: VLESS_LINK, ...overrides };
}

function socksProxy(overrides: Partial<ProxySettings> = {}): ProxySettings {
  return { ...defaultProfile().proxy, enabled: true, scheme: "socks5", host: "front.example.com", port: "1080", ...overrides };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForFile(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fs.stat(filePath).then((stat) => stat.size > 0, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${filePath} was not written in time`);
}

test("readStatus reports a missing engine until a binary is available", async () => {
  const harness = await createHarness({}, { withBinary: false });
  try {
    const missing = await harness.service.readStatus();
    assert.equal(missing.installed, false);
    assert.equal(missing.source, "missing");
    assert.equal(missing.binaryPath, path.join(harness.dataDir, "xray", "bin", "linux-x64", "xray"));
    assert.equal(missing.releaseAsset, "Xray-linux-64.zip");
    assert.deepEqual(missing.instances, []);

    await harness.service["options"].saveSettings?.({ xray: { customBinaryPath: harness.engine.scriptPath } });
    const installed = await harness.service.readStatus();
    assert.equal(installed.installed, true);
    assert.equal(installed.source, "custom");
    assert.equal(installed.version, "9.9.9-test");
  } finally {
    await harness.dispose();
  }
});

test("start spawns an engine on a free loopback port and stop tears it down", async () => {
  const harness = await createHarness();
  const events: string[] = [];
  try {
    const handle = await harness.service.start({
      ownerId: "profile-1",
      proxy: xrayProxy({ ipStrategy: "ipv4-first" }),
      onEvent: (level, message, detail) => events.push(`${level}:${message}:${detail ?? ""}`),
    });
    assert.equal(handle.localProxyUrl, `socks5://127.0.0.1:${handle.port}`);
    assert.equal(handle.upstream, "vless://****@node.example.com:443#Node");
    assert.equal(handle.preProxy, undefined);
    assert.equal(await isLocalPortListening(handle.port), true);

    const status = await harness.service.readStatus();
    assert.equal(status.instances.length, 1);
    assert.equal(status.instances[0].ownerId, "profile-1");
    assert.equal(status.instances[0].port, handle.port);
    assert.equal(status.instances[0].restarts, 0);

    const config = harness.engine.launches.at(-1)!.config as {
      log: { loglevel: string };
      inbounds: Array<{ port: number; protocol: string }>;
      outbounds: Array<{ tag: string; protocol: string; streamSettings?: { sockopt?: { domainStrategy?: string }; realitySettings?: { fingerprint?: string } } }>;
    };
    assert.equal(config.inbounds[0].port, handle.port);
    assert.equal(config.inbounds[0].protocol, "socks");
    assert.equal(config.log.loglevel, "warning");
    assert.equal(config.outbounds[0].protocol, "vless");
    assert.deepEqual(config.outbounds[0].streamSettings?.sockopt, { domainStrategy: "UseIPv4v6" });
    // "auto" uTLS has no brand left to follow: profiles no longer carry one, so it settles on chrome.
    assert.equal(config.outbounds[0].streamSettings?.realitySettings?.fingerprint, "chrome");
    assert.ok(events.some((event) => event.startsWith("info:Xray 引擎已启动")));

    await handle.stop();
    assert.equal(await isLocalPortListening(handle.port), false);
    assert.deepEqual((await harness.service.readStatus()).instances, []);
  } finally {
    await harness.dispose();
  }
});

test("start chains a native proxy behind a front proxy and masks both", async () => {
  const harness = await createHarness();
  try {
    const handle = await harness.service.start({
      ownerId: "profile-chain",
      proxy: socksProxy({ host: "target.example.com", port: "1081", preProxyId: "proxy-front" }),
      preProxy: xrayProxy(),
    });
    assert.equal(handle.upstream, "socks5://target.example.com:1081");
    assert.equal(handle.preProxy, "vless://****@node.example.com:443#Node");
    const config = harness.engine.launches.at(-1)!.config as {
      outbounds: Array<{ tag: string; protocol: string; settings: unknown; streamSettings?: { sockopt?: unknown } }>;
    };
    assert.equal(config.outbounds[0].protocol, "socks");
    assert.deepEqual(config.outbounds[0].settings, { address: "target.example.com", port: 1081 });
    assert.deepEqual(config.outbounds[0].streamSettings?.sockopt, { dialerProxy: "proxy-pre" });
    assert.equal(config.outbounds[1].tag, "proxy-pre");
    assert.equal(config.outbounds[1].protocol, "vless");
    assert.deepEqual(config.outbounds[1].settings, { address: "node.example.com", port: 443, id: UUID, encryption: "none" });
  } finally {
    await harness.dispose();
  }
});

test("a proxy's own uTLS fingerprint overrides the global setting per outbound", async () => {
  const harness = await createHarness({ xray: { utlsFingerprint: "firefox" } });
  try {
    await harness.service.start({
      ownerId: "profile-utls",
      proxy: xrayProxy({ utlsFingerprint: "qq" }),
      // An empty value inherits the global setting; the two hops resolve independently.
      preProxy: xrayProxy({ utlsFingerprint: "" }),
    });
    const config = harness.engine.launches.at(-1)!.config as {
      outbounds: Array<{ tag: string; streamSettings?: { realitySettings?: { fingerprint?: string } } }>;
    };
    assert.equal(config.outbounds[0].streamSettings?.realitySettings?.fingerprint, "qq");
    assert.equal(config.outbounds[1].streamSettings?.realitySettings?.fingerprint, "firefox");

    // "auto" is a value, not a synonym for inherit: it overrides the concrete global. With no brand
    // left on a profile it resolves to chrome, which is the editor's separate "Auto" option.
    await harness.service.start({
      ownerId: "profile-utls-auto",
      proxy: xrayProxy({ utlsFingerprint: "auto" }),
    });
    const autoConfig = harness.engine.launches.at(-1)!.config as {
      outbounds: Array<{ tag: string; streamSettings?: { realitySettings?: { fingerprint?: string } } }>;
    };
    assert.equal(autoConfig.outbounds[0].streamSettings?.realitySettings?.fingerprint, "chrome");
  } finally {
    await harness.dispose();
  }
});

test("start retries on another port when the engine reports a bind failure", async () => {
  const harness = await createHarness();
  try {
    harness.engine.plans.push({ failBind: true });
    const handle = await harness.service.start({ ownerId: "profile-bind", proxy: xrayProxy() });
    assert.equal(harness.engine.spawnCount, 2);
    assert.equal(await isLocalPortListening(handle.port), true);
  } finally {
    await harness.dispose();
  }
});

test("start preserves the fatal error after long warnings and leaves no instance when the engine exits", async () => {
  const harness = await createHarness();
  try {
    harness.engine.plans.push({ exitCode: 23 });
    await assert.rejects(
      harness.service.start({ ownerId: "profile-dead", proxy: xrayProxy() }),
      { code: "XRAY_STARTUP_FAILED", message: /code 23.*settings\.vnext.*has been removed/ },
    );
    assert.equal(harness.engine.spawnCount, 1);
    assert.deepEqual((await harness.service.readStatus()).instances, []);
    const lastError = (await harness.service.readStatus()).lastError ?? "";
    assert.match(lastError, /Xray 引擎启动失败.*settings\.vnext/);
    assert.doesNotMatch(lastError, /\[Warning\]/);
  } finally {
    await harness.dispose();
  }
});

test("start keeps the root cause when the failure line carries a timestamp prefix", async () => {
  const harness = await createHarness();
  try {
    harness.engine.plans.push({ exitCode: 23, prefixedFailure: true });
    await assert.rejects(
      harness.service.start({ ownerId: "profile-prefixed", proxy: xrayProxy() }),
      { code: "XRAY_STARTUP_FAILED", message: /code 23.*settings\.vnext.*has been removed/ },
    );
    const lastError = (await harness.service.readStatus()).lastError ?? "";
    assert.match(lastError, /Xray 引擎启动失败.*settings\.vnext/);
    assert.doesNotMatch(lastError, /\[Warning\]/);
  } finally {
    await harness.dispose();
  }
});

test("start refuses without a binary and rejects an unparsable share link", async () => {
  const harness = await createHarness({}, { withBinary: false });
  try {
    await assert.rejects(
      harness.service.start({ ownerId: "profile-none", proxy: xrayProxy() }),
      (error: unknown) => (error as { code?: string }).code === "XRAY_ENGINE_MISSING",
    );
  } finally {
    await harness.dispose();
  }
  const withBinary = await createHarness();
  try {
    await assert.rejects(withBinary.service.start({ ownerId: "profile-bad", proxy: xrayProxy({ shareLink: "vless://broken" }) }));
    assert.equal(withBinary.engine.spawnCount, 0);
  } finally {
    await withBinary.dispose();
  }
});

test("a crashed engine is restarted on the same port while the session runs", async () => {
  const harness = await createHarness();
  const events: string[] = [];
  try {
    harness.engine.plans.push({ crashAfterMs: 200 });
    const handle = await harness.service.start({
      ownerId: "profile-crash",
      proxy: xrayProxy(),
      onEvent: (level, message) => events.push(`${level}:${message}`),
    });
    await waitFor(() => events.includes("info:Xray 引擎已恢复"));
    assert.equal(harness.engine.spawnCount, 2);
    assert.equal(await isLocalPortListening(handle.port), true);
    const status = await harness.service.readStatus();
    assert.equal(status.instances[0]?.restarts, 1);
    assert.equal(status.instances[0]?.port, handle.port);
  } finally {
    await harness.dispose();
  }
});

test("a start that is superseded while the engine boots neither untracks nor outlives its successor", async () => {
  const harness = await createHarness();
  try {
    harness.engine.plans.push({ startDelayMs: 400 }, { startDelayMs: 100 });
    const first = harness.service.start({ ownerId: "profile-relaunch", proxy: xrayProxy() });
    const firstOutcome = assert.rejects(first, { code: "XRAY_START_CANCELLED" });
    await waitFor(() => harness.engine.spawnCount === 1);
    // What the session layer does: Stop finds nothing to stop yet, and Launch starts again.
    const second = await harness.service.start({ ownerId: "profile-relaunch", proxy: xrayProxy() });
    await firstOutcome;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(harness.service.listInstances().map((instance) => instance.port), [second.port]);
    assert.equal(harness.engine.children[0].exitCode !== null || harness.engine.children[0].signalCode !== null, true);
    assert.equal(await isLocalPortListening(second.port), true);

    // Crash recovery still knows the second one, and its handle stops it.
    harness.engine.children[1].kill("SIGKILL");
    await waitFor(() => harness.engine.spawnCount === 3 && harness.service.listInstances()[0]?.restarts === 1);
    await second.stop();
    assert.deepEqual(harness.service.listInstances(), []);
    assert.equal(harness.engine.children.every((child) => child.exitCode !== null || child.signalCode !== null), true);
  } finally {
    await harness.dispose();
  }
});

test("simultaneous starts and a stale handle leave exactly the newest engine", async () => {
  const harness = await createHarness();
  try {
    const starts = await Promise.allSettled([1, 2, 3].map(() => harness.service.start({ ownerId: "profile-burst", proxy: xrayProxy() })));
    assert.deepEqual(starts.map((start) => start.status), ["rejected", "rejected", "fulfilled"]);
    const older = (starts[2] as PromiseFulfilledResult<Awaited<ReturnType<XrayService["start"]>>>).value;
    const newer = await harness.service.start({ ownerId: "profile-burst", proxy: xrayProxy() });
    await older.stop();
    assert.equal(await isLocalPortListening(newer.port), true, "an old handle stops its own engine only");
    assert.equal(harness.engine.children.filter((child) => child.exitCode === null && child.signalCode === null).length, 1);
  } finally {
    await harness.dispose();
  }
});

test("a stop signal cancels an engine that is still starting", async () => {
  const harness = await createHarness();
  const controller = new AbortController();
  try {
    harness.engine.plans.push({ startDelayMs: 3_000 });
    const start = assert.rejects(
      harness.service.start({ ownerId: "profile-abort", proxy: xrayProxy(), signal: controller.signal }),
      { name: "AbortError" },
    );
    await waitFor(() => harness.engine.spawnCount === 1);
    controller.abort();
    await start;
    const [child] = harness.engine.children;
    assert.equal(child.exitCode !== null || child.signalCode !== null, true);
    assert.deepEqual(harness.service.listInstances(), []);
    assert.equal((await harness.service.readStatus()).lastError, undefined);
  } finally {
    await harness.dispose();
  }
});

test("another program on the port is never taken for the engine", async () => {
  for (const logLevel of ["warning", "none"] as const) {
    const harness = await createHarness({ xray: { logLevel } });
    const events: string[] = [];
    const squatter = createServer((socket) => socket.destroy());
    try {
      harness.engine.plans.push({ startDelayMs: 100 });
      const starting = harness.service.start({ ownerId: "profile-taken", proxy: xrayProxy(), onEvent: (_level, message) => events.push(message) });
      await waitFor(() => harness.engine.spawnCount === 1);
      const stolen = (harness.engine.launches[0].config as { inbounds: Array<{ port: number }> }).inbounds[0].port;
      await new Promise<void>((resolve) => squatter.listen(stolen, "127.0.0.1", resolve));
      const handle = await starting;
      assert.notEqual(handle.port, stolen);
      assert.equal(harness.engine.spawnCount, 2);

      // The same during the wait before a restart: no recovery is claimed, and the budget runs out loudly.
      const running = harness.engine.children[1];
      const second = createServer((socket) => socket.destroy());
      running.once("exit", () => second.listen(handle.port, "127.0.0.1"));
      running.kill("SIGKILL");
      try {
        await waitFor(() => events.includes("Xray 引擎重启次数已达上限"));
        assert.equal(events.includes("Xray 引擎已恢复"), false);
      } finally {
        await new Promise((resolve) => second.close(resolve));
      }
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
      await harness.dispose();
    }
  }
});

test("credentials are on disk only while an engine reads them, and a check leaves nothing", async () => {
  const harness = await createHarness();
  const instances = path.join(harness.dataDir, "xray", "instances");
  try {
    const session = await harness.service.start({ ownerId: "profile-files", proxy: xrayProxy() });
    assert.deepEqual((await fs.readdir(path.join(instances, "profile-files"))).filter((name) => name.includes("config")), []);
    await harness.service.withTemporaryProxy({ proxy: xrayProxy() }, async () => undefined);
    harness.engine.plans.push({ exitCode: 23 });
    await assert.rejects(harness.service.withTemporaryProxy({ proxy: xrayProxy() }, async () => undefined), { code: "XRAY_STARTUP_FAILED" });
    assert.deepEqual(await fs.readdir(instances), ["profile-files"]);
    assert.equal(harness.engine.launches.length, 3);
    if (process.platform !== "win32") {
      assert.deepEqual(harness.engine.launches.map((launch) => launch.mode), [0o600, 0o600, 0o600]);
      assert.equal((await fs.stat(path.join(instances, "profile-files"))).mode & 0o777, 0o700);
    }

    // The log outlives the session, until the environment is deleted; a live one is left alone.
    await waitForFile(path.join(instances, "profile-files", "xray.log"));
    if (process.platform !== "win32") assert.equal((await fs.stat(path.join(instances, "profile-files", "xray.log"))).mode & 0o777, 0o600);
    await harness.service.removeInstanceData("profile-files");
    assert.deepEqual(await fs.readdir(instances), ["profile-files"]);
    await session.stop();
    assert.deepEqual(await fs.readdir(path.join(instances, "profile-files")), ["xray.log"]);
    await harness.service.removeInstanceData("profile-files");
    assert.deepEqual(await fs.readdir(instances), []);
  } finally {
    await harness.dispose();
  }
});

test("the startup sweep removes leftovers of earlier versions but not a live session", async () => {
  const harness = await createHarness();
  const instances = path.join(harness.dataDir, "xray", "instances");
  try {
    for (const name of ["check_abc", "profile-gone", "profile-live"]) {
      await fs.mkdir(path.join(instances, name), { recursive: true });
      await fs.writeFile(path.join(instances, name, "config.json"), "secret");
    }
    const session = await harness.service.start({ ownerId: "profile-live", proxy: xrayProxy() });
    await waitForFile(path.join(instances, "profile-live", "xray.log"));
    await harness.service.sweepInstanceData();
    assert.deepEqual(await fs.readdir(instances), ["profile-live"]);
    assert.deepEqual(await fs.readdir(path.join(instances, "profile-live")), ["xray.log"]);
    await session.stop();
  } finally {
    await harness.dispose();
  }
});

test("visited hosts stay out of the log unless a detailed level was chosen", async () => {
  for (const [logLevel, logged] of [["warning", false], ["error", false], ["debug", true]] as const) {
    const harness = await createHarness({ xray: { logLevel } });
    try {
      const session = await harness.service.start({ ownerId: "profile-log", proxy: xrayProxy() });
      const logPath = path.join(harness.dataDir, "xray", "instances", "profile-log", "xray.log");
      await waitForFile(logPath);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await session.stop();
      assert.equal((await fs.readFile(logPath, "utf8")).includes("visited.example"), logged, logLevel);
    } finally {
      await harness.dispose();
    }
  }
});

test("a node the engine cannot run is refused before anything is started", async () => {
  const harness = await createHarness();
  const quic = "trojan://secret@quic.example.com:443?type=quic";
  try {
    await assert.rejects(
      harness.service.start({ ownerId: "profile-quic", proxy: xrayProxy({ shareLink: quic }) }),
      { code: "XRAY_NODE_UNSUPPORTED", message: /QUIC/ },
    );
    await assert.rejects(
      harness.service.start({ ownerId: "profile-quic", proxy: socksProxy(), preProxy: xrayProxy({ shareLink: quic }) }),
      { code: "XRAY_NODE_UNSUPPORTED", message: /前置代理/ },
    );
    assert.equal(harness.engine.spawnCount, 0);
  } finally {
    await harness.dispose();
  }
});

const CERTIFICATE_FAILURE = "app/proxyman/outbound: failed to process outbound traffic > proxy/trojan: failed to find an available destination > tls: failed to verify certificate: x509: certificate signed by unknown authority";

test("a node that asks to skip certificate verification runs with verification, and the session log says so", async () => {
  const harness = await createHarness({ xray: { logLevel: "info" } });
  const insecure = xrayProxy({ shareLink: "trojan://secret@self.example.com:443?allowInsecure=1" });
  const events: string[] = [];
  const onEvent = (level: string, _message: string, detail?: string) => { if (level === "warn") events.push(detail ?? ""); };
  try {
    harness.engine.plans.push({ infoLog: `${CERTIFICATE_FAILURE}\n${CERTIFICATE_FAILURE}` });
    await harness.service.start({ ownerId: "profile-insecure", proxy: insecure, onEvent });
    assert.doesNotMatch(JSON.stringify(harness.engine.launches[0].config), /allowInsecure|pinnedPeerCert/);
    await waitFor(() => events.length >= 2);
    assert.match(events[0], /证书仍会正常校验.*证书指纹/);
    // Reported once, however often the engine repeats it.
    assert.match(events[1], /服务器证书未通过校验.*证书指纹/);
    assert.equal(events.length, 2);

    events.length = 0;
    await harness.service.start({ ownerId: "profile-front", proxy: socksProxy(), preProxy: insecure, onEvent });
    assert.equal(events.length, 1);
    assert.match(events[0], /^前置代理：.*证书指纹/);

    // With a pin there is nothing to warn about.
    events.length = 0;
    await harness.service.start({ ownerId: "profile-pinned", proxy: xrayProxy({ shareLink: `${insecure.shareLink}&pcs=${"ab".repeat(32)}` }), onEvent });
    assert.match(JSON.stringify(harness.engine.launches.at(-1)!.config), /"pinnedPeerCertSha256":"(?:ab){32}"/);
    assert.deepEqual(events, []);
  } finally {
    await harness.dispose();
  }
});

test("a check that fails on the certificate of such a node points to the missing fingerprint", async () => {
  const harness = await createHarness();
  const probe = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    throw new Error("probe failed");
  };
  try {
    harness.engine.plans.push({ infoLog: CERTIFICATE_FAILURE }, { infoLog: "dial tcp: i/o timeout" }, { infoLog: CERTIFICATE_FAILURE });
    const insecure = xrayProxy({ shareLink: "trojan://secret@self.example.com:443?allowInsecure=1" });
    await assert.rejects(harness.service.withTemporaryProxy({ proxy: insecure }, probe), /^Error: probe failed .*x509.*服务器证书未通过校验.*证书指纹/);
    await assert.rejects(harness.service.withTemporaryProxy({ proxy: insecure }, probe), (error: Error) => !error.message.includes("证书"));
    // Any other node keeps the chosen level.
    await assert.rejects(harness.service.withTemporaryProxy({ proxy: xrayProxy() }, probe), { message: "probe failed" });
    assert.equal((harness.engine.launches[2].config as { log: { loglevel: string } }).log.loglevel, "warning");
  } finally {
    await harness.dispose();
  }
});

test("cancelling a temporary check during startup reaps its process without reporting an engine failure", async () => {
  const harness = await createHarness();
  const controller = new AbortController();
  try {
    harness.engine.plans.push({ failBind: true });
    const check = harness.service.withTemporaryProxy({ proxy: xrayProxy(), signal: controller.signal }, async () => {
      assert.fail("a cancelled check should not start the probe");
    });
    await waitFor(() => harness.engine.spawnCount > 0);
    controller.abort();
    await assert.rejects(check, { name: "AbortError" });
    assert.equal(harness.engine.spawnCount, 1);
    const status = await harness.service.readStatus();
    assert.deepEqual(status.instances, []);
    assert.equal(status.lastError, undefined);
  } finally {
    await harness.dispose();
  }
});

test("withTemporaryProxy always stops the check instance", async () => {
  const harness = await createHarness();
  try {
    let seenPort = 0;
    const result = await harness.service.withTemporaryProxy({ proxy: xrayProxy() }, async (localProxyUrl) => {
      seenPort = Number(new URL(localProxyUrl).port);
      assert.equal(await isLocalPortListening(seenPort), true);
      assert.equal((await harness.service.readStatus()).instances.length, 1);
      return "ok";
    });
    assert.equal(result, "ok");
    assert.equal(await isLocalPortListening(seenPort), false);
    assert.deepEqual((await harness.service.readStatus()).instances, []);

    await assert.rejects(
      harness.service.withTemporaryProxy({ proxy: xrayProxy() }, async () => {
        throw new Error("probe failed");
      }),
      /probe failed/,
    );
    assert.deepEqual((await harness.service.readStatus()).instances, []);
  } finally {
    await harness.dispose();
  }
});

test("install downloads, verifies and unpacks the release for this platform", async () => {
  const harness = await createHarness({}, { withBinary: false });
  const archive = zipSync({
    "Xray-linux-64/xray": new TextEncoder().encode("#!/bin/sh\necho fake\n"),
    "geoip.dat": new TextEncoder().encode("geoip"),
    "geosite.dat": new TextEncoder().encode("geosite"),
    "README.md": new TextEncoder().encode("readme"),
  });
  const digest = await sha256Hex(archive);
  const assets = [{ name: "Xray-windows-64.zip", digest: `sha256:${"0".repeat(64)}` }, { name: "Xray-linux-64.zip", digest: `sha256:${digest}` }];
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url === "https://api.github.com/repos/XTLS/Xray-core/releases/latest") {
      return new Response(JSON.stringify({ tag_name: "v25.9.1", assets }), { status: 200 });
    }
    if (url === "https://mirror.example.test/https://github.com/XTLS/Xray-core/releases/download/v25.9.1/Xray-linux-64.zip") {
      // A declared length is what lets the panel show a percentage rather than a spinner.
      return new Response(archive, { status: 200, headers: { "content-length": String(archive.byteLength) } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const service = new XrayService({
    dataDir: harness.dataDir,
    readSettings: async () => harness.settings(),
    saveSettings: (patch) => harness.service["options"].saveSettings!(patch),
    fetchImpl,
    resolveMirrorPrefix: async () => "https://mirror.example.test/",
    spawnImpl: harness.engine.spawnImpl,
    execFileImpl: harness.engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  try {
    const status = await service.install();
    assert.equal(status.installed, true);
    assert.equal(status.source, "managed");
    assert.equal(status.version, "9.9.9-test");
    const binaryDir = path.join(harness.dataDir, "xray", "bin", "linux-x64");
    assert.equal(await fs.readFile(path.join(binaryDir, "xray"), "utf8"), "#!/bin/sh\necho fake\n");
    assert.equal(await fs.readFile(path.join(binaryDir, "geoip.dat"), "utf8"), "geoip");
    assert.equal(await fs.readFile(path.join(binaryDir, "geosite.dat"), "utf8"), "geosite");
    if (process.platform !== "win32") assert.equal((await fs.stat(path.join(binaryDir, "xray"))).mode & 0o111, 0o111);
    assert.equal(harness.settings().xray.lastUpdateCheck?.latestVersion, "25.9.1");
    assert.equal(harness.settings().xray.lastUpdateCheck?.updateAvailable, false);
    assert.ok(requested.some((url) => url.startsWith("https://mirror.example.test/")), "the mirror prefix is applied to the download");
    assert.equal(requested.some((url) => url.endsWith(".dgst")), false, "the digest GitHub's API reports is enough");

    // A second install over the existing directory replaces it cleanly.
    await service.install();
    assert.equal(await fs.readFile(path.join(binaryDir, "geosite.dat"), "utf8"), "geosite");
    assert.deepEqual(
      (await fs.readdir(path.join(harness.dataDir, "xray", "bin"))).sort(),
      ["linux-x64"],
    );
  } finally {
    await harness.dispose();
  }
});

test("install reports the transfer phase and byte counts while it runs", async () => {
  const harness = await createHarness({}, { withBinary: false });
  const archive = zipSync({ "Xray-linux-64/xray": new TextEncoder().encode("#!/bin/sh\necho fake\n") });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.github.com/repos/XTLS/Xray-core/releases/latest") {
      return new Response(JSON.stringify({ tag_name: "v25.9.1" }), { status: 200 });
    }
    if (url.endsWith("Xray-linux-64.zip")) {
      return new Response(archive, { status: 200, headers: { "content-length": String(archive.byteLength) } });
    }
    return new Response(`SHA2-256= ${await sha256Hex(archive)}`, { status: 200 });
  }) as typeof fetch;
  const service = new XrayService({
    dataDir: harness.dataDir,
    readSettings: async () => harness.settings(),
    saveSettings: (patch) => harness.service["options"].saveSettings!(patch),
    fetchImpl,
    spawnImpl: harness.engine.spawnImpl,
    execFileImpl: harness.engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  try {
    // A status read can land between phases, so the test samples through the same hook the bar reads.
    const observed: Array<{ phase?: string; received?: number; total?: number }> = [];
    const phases: string[] = [];
    const originalRecord = service["recordDownloadProgress"];
    service["recordDownloadProgress"] = function (this: XrayService, received: number, total: number | undefined) {
      observed.push({ phase: this["operation"]?.phase, received, total });
      return originalRecord.call(this, received, total);
    };
    const originalPhase = service["setOperationPhase"];
    service["setOperationPhase"] = function (this: XrayService, phase: XrayEngineOperationPhase) {
      phases.push(phase);
      return originalPhase.call(this, phase);
    };
    const status = await service.install();
    assert.equal(status.operation, undefined);

    assert.deepEqual(phases, ["checking", "downloading", "verifying", "installing"]);
    assert.ok(observed.length > 0, "the download reports progress");
    assert.equal(observed[0]?.phase, "downloading");
    assert.equal(observed[0]?.total, archive.byteLength);
    const last = observed.at(-1);
    assert.equal(last?.received, archive.byteLength, "the final report carries the whole archive");
    assert.equal(last?.total, archive.byteLength);
  } finally {
    await harness.dispose();
  }
});

test("install rejects a checksum mismatch and a running engine", async () => {
  const harness = await createHarness();
  const archive = zipSync({ xray: new TextEncoder().encode("fake") });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/releases/latest")) return new Response(JSON.stringify({ tag_name: "v25.9.1" }), { status: 200 });
    if (url.endsWith(".zip.dgst")) return new Response(`SHA2-256= ${"0".repeat(64)}\n`, { status: 200 });
    if (url.endsWith(".zip")) return new Response(archive, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const service = new XrayService({
    dataDir: harness.dataDir,
    readSettings: async () => normalizeSettings(),
    fetchImpl,
    spawnImpl: harness.engine.spawnImpl,
    execFileImpl: harness.engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  try {
    await assert.rejects(service.install(), (error: unknown) => (error as { code?: string }).code === "XRAY_CHECKSUM_MISMATCH");
    assert.equal((await service.readStatus()).installed, false);

    await harness.service.start({ ownerId: "profile-busy", proxy: xrayProxy() });
    await assert.rejects(harness.service.install(), (error: unknown) => (error as { code?: string }).code === "XRAY_INSTANCES_RUNNING");
  } finally {
    await harness.dispose();
  }
});

test("checkUpdate compares the installed version with the latest release and persists the answer", async () => {
  const harness = await createHarness();
  const fetchImpl = (async () => new Response(JSON.stringify({ tag_name: "v99.0.0" }), { status: 200 })) as typeof fetch;
  const service = new XrayService({
    dataDir: harness.dataDir,
    readSettings: async () => harness.settings(),
    saveSettings: (patch) => harness.service["options"].saveSettings!(patch),
    fetchImpl,
    spawnImpl: harness.engine.spawnImpl,
    execFileImpl: harness.engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  try {
    const check = await service.checkUpdate();
    assert.equal(check.currentVersion, "9.9.9-test");
    assert.equal(check.latestVersion, "99.0.0");
    assert.equal(check.updateAvailable, true);
    assert.equal(check.downloadUrl, "https://github.com/XTLS/Xray-core/releases/download/v99.0.0/Xray-linux-64.zip");
    assert.equal(harness.settings().xray.lastUpdateCheck?.latestVersion, "99.0.0");
    assert.equal((await service.readStatus()).lastUpdateCheck?.updateAvailable, true);
  } finally {
    await harness.dispose();
  }
});

test("checkUpdate records a lookup failure instead of throwing", async () => {
  const harness = await createHarness();
  const fetchImpl = (async () => new Response("rate limited", { status: 403 })) as typeof fetch;
  const service = new XrayService({
    dataDir: harness.dataDir,
    readSettings: async () => harness.settings(),
    saveSettings: (patch) => harness.service["options"].saveSettings!(patch),
    fetchImpl,
    spawnImpl: harness.engine.spawnImpl,
    execFileImpl: harness.engine.execFileImpl,
    platform: "linux",
    arch: "x64",
    log: () => undefined,
  });
  try {
    const check = await service.checkUpdate();
    assert.equal(check.updateAvailable, false);
    assert.match(check.error ?? "", /HTTP 403/);
  } finally {
    await harness.dispose();
  }
});

test("engineLogHint keeps the engine's own explanation and drops the log noise", () => {
  const log = [
    "Xray 26.3.27 (Xray, Penetrates Everything.)",
    "2026/09/08 01:22:18.992190 [Info] infra/conf/serial: Reading config: &{Name:config.json Format:json}",
    "2026/09/08 01:22:19.001 [Warning] core: Xray 26.3.27 started",
    "2026/09/08 01:22:20.120 from tcp:127.0.0.1:52768 accepted tcp:ip.example:443 [socks-in -> proxy-main]",
    "2026/09/08 01:22:20.320 [Warning] [1234] app/proxyman/outbound: failed to process outbound traffic > proxy/vless/outbound: failed to find an available destination > dial tcp: lookup hk.example.invalid: no such host",
  ].join("\n");
  assert.equal(
    engineLogHint(log),
    "[1234] app/proxyman/outbound: failed to process outbound traffic > proxy/vless/outbound: failed to find an available destination > dial tcp: lookup hk.example.invalid: no such host",
  );
  assert.equal(engineLogHint("Xray started\nall good"), undefined);
  assert.equal(engineLogHint(""), undefined);
});

test("version and digest helpers", () => {
  assert.equal(compareVersions("25.9.1", "25.9.0"), 1);
  assert.equal(compareVersions("v25.9.1", "25.9.1"), 0);
  assert.equal(compareVersions("1.8.24", "1.8.3"), 1);
  assert.equal(compareVersions("1.8.3", "1.10.0"), -1);
  assert.equal(parseSha256Digest(`MD5= x\nSHA2-256= ${"a".repeat(64)}\n`), "a".repeat(64));
  assert.equal(parseSha256Digest("SHA256: " + "b".repeat(64)), "b".repeat(64));
  assert.equal(parseSha256Digest("nothing here"), undefined);
});

test("install trusts only a digest that came from GitHub itself", async () => {
  const mirror = "https://mirror.example.test/";
  const api = "https://api.github.com/repos/XTLS/Xray-core/releases/latest";
  const official = "https://github.com/XTLS/Xray-core/releases/download/v25.9.1/Xray-linux-64.zip";
  const archive = zipSync({ xray: new TextEncoder().encode("genuine") });
  const altered = zipSync({ xray: new TextEncoder().encode("altered") });
  const digest = await sha256Hex(archive);
  const alteredDigest = await sha256Hex(altered);
  const releaseBody = JSON.stringify({ tag_name: "v25.9.1" });
  const mirrored = {
    [`${mirror}${api}`]: JSON.stringify({ tag_name: "v25.9.1", assets: [{ name: "Xray-linux-64.zip", digest: `sha256:${alteredDigest}` }] }),
    [`${mirror}${official}.dgst`]: `SHA2-256= ${alteredDigest}`,
  };
  const cases: Array<{ name: string; served: Record<string, string | Uint8Array>; code?: string }> = [
    {
      name: "the API's digest rejects an altered archive although the mirror's own digest matches it",
      served: {
        ...mirrored,
        [api]: JSON.stringify({ tag_name: "v25.9.1", assets: [{ name: "Xray-linux-64.zip", digest: `sha256:${digest}` }] }),
        [`${mirror}${official}`]: altered,
      },
      code: "XRAY_CHECKSUM_MISMATCH",
    },
    {
      name: "the direct .dgst file stands in when the API was only reachable through the mirror",
      served: { ...mirrored, [`${official}.dgst`]: `SHA2-256= ${digest}`, [`${mirror}${official}`]: archive },
    },
    {
      name: "and rejects an altered archive then too",
      served: { ...mirrored, [`${official}.dgst`]: `SHA2-256= ${digest}`, [`${mirror}${official}`]: altered },
      code: "XRAY_CHECKSUM_MISMATCH",
    },
    {
      name: "without any digest from GitHub nothing is installed",
      served: { ...mirrored, [`${mirror}${official}`]: archive },
      code: "XRAY_DIGEST_UNAVAILABLE",
    },
    {
      name: "also without a mirror",
      served: { [api]: releaseBody, [official]: archive },
      code: "XRAY_DIGEST_UNAVAILABLE",
    },
    {
      name: "a tag from the mirror cannot point the direct request at another repository",
      served: {
        [`${mirror}${api}`]: JSON.stringify({ tag_name: "v1.2.3/../../../../../evil/repo/releases/download/v1" }),
      },
      code: "XRAY_RELEASE_LOOKUP_FAILED",
    },
  ];
  for (const { name, served, code } of cases) {
    const harness = await createHarness({}, { withBinary: false });
    const requested: string[] = [];
    const service = new XrayService({
      dataDir: harness.dataDir,
      readSettings: async () => harness.settings(),
      fetchImpl: (async (input: string) => {
        requested.push(input);
        const body = served[input];
        return body === undefined ? new Response("not found", { status: 404 }) : new Response(body as BodyInit, { status: 200 });
      }) as unknown as typeof fetch,
      resolveMirrorPrefix: async () => (name === "also without a mirror" ? undefined : mirror),
      spawnImpl: harness.engine.spawnImpl,
      execFileImpl: harness.engine.execFileImpl,
      platform: "linux",
      arch: "x64",
      log: () => undefined,
    });
    try {
      if (code) await assert.rejects(service.install(), { code }, name);
      else await service.install();
      assert.equal((await service.readStatus()).installed, !code, name);
      assert.equal(requested.includes(`${mirror}${official}.dgst`), false, name);
      assert.equal(requested.some((url) => url.includes("evil")), false, name);
    } finally {
      await harness.dispose();
    }
  }
});

async function sha256Hex(data: Uint8Array): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(data).digest("hex");
}
