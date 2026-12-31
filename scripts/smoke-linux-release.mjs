import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crashPackagedApp, createSmokeDirectory, killGroup, startPackagedApp, unpackAppImage, withDisplay } from "./packaged-app.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appImagePath = path.join(root, "release", "CBPanel-linux-x64.AppImage");
const port = process.env.CBPANEL_RELEASE_SMOKE_PORT ? Number(process.env.CBPANEL_RELEASE_SMOKE_PORT) : await findFreePort();
const token = process.env.CBPANEL_RELEASE_SMOKE_TOKEN ?? `smoke-${Date.now()}`;

if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`Invalid release smoke port: ${process.env.CBPANEL_RELEASE_SMOKE_PORT}`);
}

await assertExists(appImagePath, "Linux AppImage is missing.");
const smokeDir = await createSmokeDirectory();

const display = await withDisplay();
let child;
try {
  const app = await unpackAppImage(appImagePath, smokeDir);
  child = await startPackagedApp(app, { port, token, env: display.env });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/state`);
  if (unauthorized.status !== 401) {
    throw new Error(`Expected missing token to return 401, got ${unauthorized.status}.`);
  }

  const runtime = await fetchJson(`http://127.0.0.1:${port}/api/desktop/runtime`, token);
  if (runtime.shell !== "desktop" || runtime.platform !== "linux") {
    throw new Error(`Unexpected Linux runtime payload: ${JSON.stringify(runtime)}`);
  }

  const state = await fetchJson(`http://127.0.0.1:${port}/api/state`, token);
  if (!state.settings || state.storage?.kind !== "sqlite" || !Array.isArray(state.profiles)) {
    throw new Error("State payload does not include settings, sqlite storage, and profiles.");
  }

  const binary = await fetchJson(`http://127.0.0.1:${port}/api/binary`, token);
  if (typeof binary.core?.versions?.wrapperVersion !== "string" || !binary.core.versions.wrapperVersion.trim()) {
    throw new Error(`Binary API payload does not include packaged CloakBrowser wrapper version: ${JSON.stringify(binary.core?.versions)}`);
  }
  if (!String(binary.platform).startsWith("linux")) {
    throw new Error(`Binary API did not report a Linux CloakBrowser platform: ${JSON.stringify(binary)}`);
  }

  const dependencies = await fetchJson(`http://127.0.0.1:${port}/api/release-smoke/dependencies`, token);
  assertPackagedDependencies(dependencies);

  await crashPackagedApp(child, { port, token });

  console.log("Linux release smoke passed: the app inside the AppImage starts its sidecar, sidecar auth, runtime API, binary API, packaged dependencies and SQLite state work, and the sidecar ends with the shell.");
} finally {
  if (child) killGroup(child);
  display.stop();
  await fs.rm(smokeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
}

async function fetchJson(url, inputToken) {
  const response = await fetch(url, {
    headers: {
      "X-CBPanel-Token": inputToken,
    },
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return response.json();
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
    throw new Error(`Packaged sidecar dependency check missed expected dependencies: ${missing.join(", ")}.`);
  }
}

async function assertExists(inputPath, message) {
  try {
    await fs.access(inputPath);
  } catch {
    throw new Error(message);
  }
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
