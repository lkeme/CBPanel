import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parseRequireInstaller, requiredReleaseArtifacts } from "./release-gates.mjs";
import { resolveWindowsRustTarget, sidecarFileName, windowsTargetNeedsWebView2Loader } from "./release-target.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);
const rustTarget = resolveWindowsRustTarget();
const sidecarPath = path.join(root, "sidecars", sidecarFileName(rustTarget));
const portableDir = path.join(root, "release", "CBPanel-win-portable");
const portableZip = path.join(root, "release", "CBPanel-win-portable.zip");
const packageMetadata = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const installerPath = path.join(root, "src-tauri", "target", "release", "bundle", "nsis", `CBPanel_${packageMetadata.version}_x64-setup.exe`);
const smokePortableDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-release-smoke-"));
const smokeDataDir = path.join(smokePortableDir, "portable-data");
const smokeLogPath = path.join(smokePortableDir, "cbpanel-smoke.log");
const port = process.env.CBPANEL_RELEASE_SMOKE_PORT ? Number(process.env.CBPANEL_RELEASE_SMOKE_PORT) : await findFreePort();
const token = process.env.CBPANEL_RELEASE_SMOKE_TOKEN ?? `smoke-${Date.now()}`;
const tauriOrigin = "https://tauri.localhost";
const requireInstaller = parseRequireInstaller(process.argv);
const requireWebView2Loader = windowsTargetNeedsWebView2Loader(rustTarget);

if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`Invalid release smoke port: ${process.env.CBPANEL_RELEASE_SMOKE_PORT}`);
}

for (const artifact of requiredReleaseArtifacts({
  portableDir,
  portableZip,
  sidecarPath,
  installerPath,
  requireInstaller,
  requireWebView2Loader,
})) {
  await assertExists(artifact.path, artifact.message);
}

await prepareSmokePortableDir();

// The window stays hidden during the handshake, so a failed start only leaves the shell's own stderr and
// the log the shell keeps of the sidecar's. Keep a bounded tail of the former so a failure report can
// quote the reason without retaining megabytes.
const smokeLogHandle = await fs.open(smokeLogPath, "w").then((handle) => handle.createWriteStream());
const smokeLogTail = [];

const child = spawn(path.join(smokePortableDir, "CBPanel.exe"), {
  cwd: smokePortableDir,
  env: {
    ...process.env,
    CBPANEL_RELEASE_SMOKE: "1",
    CBPANEL_RELEASE_SMOKE_PORT: String(port),
    CBPANEL_RELEASE_SMOKE_TOKEN: token,
  },
  stdio: ["ignore", "ignore", "pipe"],
  windowsHide: true,
});
child.stderr?.setEncoding("utf8");
child.stderr?.on("data", (chunk) => {
  smokeLogHandle.write(chunk);
  smokeLogTail.push(chunk);
  if (smokeLogTail.length > 80) smokeLogTail.splice(0, smokeLogTail.length - 80);
});
child.once("exit", () => {
  smokeLogHandle.end();
});

try {
  await waitForReady(port, token, child);

  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/state`);
  if (unauthorized.status !== 401) {
    throw new Error(`Expected missing token to return 401, got ${unauthorized.status}.`);
  }

  await assertTauriWebViewCors(port, token);

  const runtime = await fetchJson(`http://127.0.0.1:${port}/api/desktop/runtime`, token);
  if (runtime.shell !== "desktop" || runtime.platform !== "windows" || runtime.chrome !== "custom") {
    throw new Error(`Unexpected runtime payload: ${JSON.stringify(runtime)}`);
  }

  const state = await fetchJson(`http://127.0.0.1:${port}/api/state`, token);
  if (!state.settings || state.storage?.kind !== "sqlite" || !Array.isArray(state.profiles)) {
    throw new Error("State payload does not include settings, sqlite storage, and profiles.");
  }
  const savedSettings = await fetchJson(`http://127.0.0.1:${port}/api/settings`, token, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ desktop: { closeBehavior: "tray" } }),
  });
  if (savedSettings.desktop?.closeBehavior !== "tray") {
    throw new Error(`Settings API did not persist close-to-tray: ${JSON.stringify(savedSettings.desktop)}`);
  }
  const persistedState = await fetchJson(`http://127.0.0.1:${port}/api/state`, token);
  if (persistedState.settings?.desktop?.closeBehavior !== "tray") {
    throw new Error(`State API did not return persisted close-to-tray: ${JSON.stringify(persistedState.settings?.desktop)}`);
  }

  const binary = await fetchJson(`http://127.0.0.1:${port}/api/binary`, token);
  if (typeof binary.installed !== "boolean" || !Array.isArray(binary.core?.env)) {
    throw new Error("Binary API payload does not include public binary info and environment metadata.");
  }
  if (typeof binary.core?.versions?.wrapperVersion !== "string" || !binary.core.versions.wrapperVersion.trim()) {
    throw new Error(`Binary API payload does not include packaged CloakBrowser wrapper version: ${JSON.stringify(binary.core?.versions)}`);
  }

  const dependencies = await fetchJson(`http://127.0.0.1:${port}/api/release-smoke/dependencies`, token);
  assertPackagedDependencies(dependencies);

  console.log(`Release smoke passed: portable app starts the sidecar, sidecar auth, Tauri WebView CORS, runtime API, binary API, packaged runtime dependencies, SQLite state${requireInstaller ? ", installer" : ""}, and portable layout are present.`);
} finally {
  await stopProcessTree(child);
  await fs.rm(smokePortableDir, { recursive: true, force: true });
}

async function waitForReady(inputPort, inputToken, inputChild) {
  // A packaged first start on a CI runner pays the full cold path: Defender scanning a fresh 38 MB
  // installer payload and a 127 MB sidecar, then SQLite initialization. The previous 20 s budget
  // reported "fetch failed" on a run whose only problem was that cold start, so the window is sized
  // for the slow case while still bounded.
  const deadline = Date.now() + 90_000;
  let lastError;
  while (Date.now() < deadline) {
    // A shell that never started the sidecar keeps the probe answering "fetch failed", which names
    // neither the exit code nor a reason. Reporting the exit as soon as it happens is what makes a
    // release failure actionable.
    if (inputChild.exitCode !== null || inputChild.signalCode !== null) {
      throw new Error(
        `Packaged app exited before the sidecar was ready (exitCode=${inputChild.exitCode}, signal=${inputChild.signalCode}). ` +
          `Last probe: ${lastError?.message ?? "none"}.${await stderrTailSuffix()}`,
      );
    }
    try {
      await fetchJson(`http://127.0.0.1:${inputPort}/api/desktop/runtime`, inputToken);
      return;
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw new Error(
    `Sidecar did not become ready within 90 s (last probe: ${lastError?.message ?? "timeout"}).${await stderrTailSuffix()}`,
  );
}

async function stderrTailSuffix() {
  const sidecarLog = await fs.readFile(path.join(smokeDataDir, "logs", "sidecar.log"), "utf8").catch(() => "");
  const sidecar = sidecarLog.trim() ? ` Sidecar stderr (last lines):\n${lastLines(sidecarLog)}` : "";
  const tail = smokeLogTail.join("").trim();
  if (!tail) return `${sidecar} Shell stderr log: ${smokeLogPath}`;
  return `${sidecar} Shell stderr (last lines):\n${lastLines(tail)}`;
}

function lastLines(text) {
  return text.trim().split(/\r?\n/).slice(-20).join("\n");
}

async function fetchJson(url, inputToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      "X-CBPanel-Token": inputToken,
    },
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

async function assertTauriWebViewCors(inputPort, inputToken) {
  const runtimeUrl = `http://127.0.0.1:${inputPort}/api/desktop/runtime`;
  const preflight = await fetch(runtimeUrl, {
    method: "OPTIONS",
    headers: {
      Origin: tauriOrigin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "x-cbpanel-token",
    },
  });
  if (preflight.status !== 204) {
    throw new Error(`Expected Tauri WebView CORS preflight to return 204, got ${preflight.status}.`);
  }
  assertCorsHeader(preflight, "access-control-allow-origin", tauriOrigin);
  assertCorsIncludes(preflight, "access-control-allow-methods", "GET");
  assertCorsIncludes(preflight, "access-control-allow-headers", "x-cbpanel-token");

  const authenticated = await fetch(runtimeUrl, {
    headers: {
      Origin: tauriOrigin,
      "X-CBPanel-Token": inputToken,
    },
  });
  if (!authenticated.ok) {
    throw new Error(`Tauri WebView authenticated runtime request returned ${authenticated.status}: ${await authenticated.text()}`);
  }
  assertCorsHeader(authenticated, "access-control-allow-origin", tauriOrigin);
}

function assertCorsHeader(response, headerName, expected) {
  const actual = response.headers.get(headerName);
  if (actual !== expected) {
    throw new Error(`Expected ${headerName} to be ${expected}, got ${actual ?? "<missing>"}.`);
  }
}

function assertCorsIncludes(response, headerName, expected) {
  const actual = response.headers.get(headerName);
  if (!actual || !actual.toLowerCase().split(",").map((value) => value.trim()).includes(expected.toLowerCase())) {
    throw new Error(`Expected ${headerName} to include ${expected}, got ${actual ?? "<missing>"}.`);
  }
}

function assertPackagedDependencies(payload) {
  if (!payload || payload.packaged !== true || !Array.isArray(payload.dependencies)) {
    throw new Error(`Unexpected release dependency health payload: ${JSON.stringify(payload)}`);
  }
  const failed = payload.dependencies.filter((dependency) => !dependency.ok);
  if (failed.length > 0) {
    throw new Error(`Packaged sidecar dependency check failed: ${JSON.stringify(failed)}`);
  }
  const expected = [
    "playwright-core",
    "socks-proxy-agent",
    "undici",
    "browser-evaluate-serialization",
    "humanize-playwright-source",
    ...(process.env.CBPANEL_RELEASE_SMOKE_HUMANIZE === "1" ? ["humanize-browser"] : []),
  ];
  const missing = expected.filter((name) => !payload.dependencies.some((dependency) => dependency.name === name && dependency.ok));
  if (missing.length > 0) {
    throw new Error(`Packaged sidecar dependency check missed expected dependencies: ${missing.join(", ")}`);
  }
}

async function assertExists(inputPath, message) {
  try {
    await fs.access(inputPath);
  } catch {
    throw new Error(message);
  }
}

async function prepareSmokePortableDir() {
  await fs.copyFile(path.join(portableDir, "CBPanel.exe"), path.join(smokePortableDir, "CBPanel.exe"));
  if (requireWebView2Loader) {
    await fs.copyFile(path.join(portableDir, "WebView2Loader.dll"), path.join(smokePortableDir, "WebView2Loader.dll"));
  }
  await fs.cp(path.join(portableDir, "sidecars"), path.join(smokePortableDir, "sidecars"), { recursive: true });
  await fs.mkdir(smokeDataDir, { recursive: true });
  await fs.writeFile(path.join(smokeDataDir, ".gitkeep"), "", "utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopProcessTree(inputChild) {
  if (!inputChild.pid || inputChild.exitCode !== null || inputChild.signalCode !== null) {
    return;
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(inputChild.pid), "/T", "/F"], { windowsHide: true });
    } catch {
      // The process may have exited after the final API assertion.
    }
  } else {
    inputChild.kill();
  }

  await sleep(500);
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a release smoke port.")));
        return;
      }
      const allocatedPort = address.port;
      server.close((error) => {
        if (error) reject(error);
        else resolve(allocatedPort);
      });
    });
  });
}
