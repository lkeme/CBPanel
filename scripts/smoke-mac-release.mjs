import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crashPackagedApp, createSmokeDirectory, killGroup, startPackagedApp, unpackDmg } from "./packaged-app.mjs";
import { currentRustTarget, isMacRustTarget, macArtifactArchForRustTarget } from "./release-target.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rustTarget = process.env.CBPANEL_RUST_TARGET ?? currentRustTarget();

if (!isMacRustTarget(rustTarget)) {
  throw new Error(`macOS release smoke only supports apple-darwin targets. Current target: ${rustTarget}`);
}

const artifactArch = macArtifactArchForRustTarget(rustTarget);
const dmgPath = path.join(root, "release", `CBPanel-macos-${artifactArch}.dmg`);
const manifestPath = path.join(root, "release", "app-update-manifest.json");
const port = process.env.CBPANEL_RELEASE_SMOKE_PORT ? Number(process.env.CBPANEL_RELEASE_SMOKE_PORT) : await findFreePort();
const token = process.env.CBPANEL_RELEASE_SMOKE_TOKEN ?? `smoke-${Date.now()}`;

if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`Invalid release smoke port: ${process.env.CBPANEL_RELEASE_SMOKE_PORT}`);
}

await assertExists(dmgPath, "macOS DMG is missing.");
await assertExists(manifestPath, "macOS update manifest is missing.");
await assertManifestContainsMacDmg(manifestPath, path.basename(dmgPath));
const smokeDir = await createSmokeDirectory();

let child;
try {
  const app = await unpackDmg(dmgPath, smokeDir);
  child = await startPackagedApp(app, { port, token });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/state`);
  if (unauthorized.status !== 401) {
    throw new Error(`Expected missing token to return 401, got ${unauthorized.status}.`);
  }

  const runtime = await fetchJson(`http://127.0.0.1:${port}/api/desktop/runtime`, token);
  if (runtime.shell !== "desktop" || runtime.platform !== "macos") {
    throw new Error(`Unexpected macOS runtime payload: ${JSON.stringify(runtime)}`);
  }

  const state = await fetchJson(`http://127.0.0.1:${port}/api/state`, token);
  if (!state.settings || state.storage?.kind !== "sqlite" || !Array.isArray(state.profiles)) {
    throw new Error("State payload does not include settings, sqlite storage, and profiles.");
  }

  const binary = await fetchJson(`http://127.0.0.1:${port}/api/binary`, token);
  if (typeof binary.core?.versions?.wrapperVersion !== "string" || !binary.core.versions.wrapperVersion.trim()) {
    throw new Error(`Binary API payload does not include packaged CloakBrowser wrapper version: ${JSON.stringify(binary.core?.versions)}`);
  }

  const dependencies = await fetchJson(`http://127.0.0.1:${port}/api/release-smoke/dependencies`, token);
  assertPackagedDependencies(dependencies);

  await crashPackagedApp(child, { port, token });

  console.log("macOS release smoke passed: the app inside the DMG starts its sidecar, sidecar auth, runtime API, binary API, packaged dependencies and SQLite state work, the sidecar ends with the shell, and the manifest is present.");
} finally {
  if (child) killGroup(child);
  await fs.rm(smokeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
}

async function assertManifestContainsMacDmg(inputPath, fileName) {
  const manifest = JSON.parse(await fs.readFile(inputPath, "utf8"));
  const artifact = manifest.artifacts?.find((item) => item.kind === "macos-dmg" && item.fileName === fileName);
  if (!artifact || typeof artifact.sha256 !== "string" || typeof artifact.size !== "number" || artifact.size <= 0) {
    throw new Error(`Update manifest does not include a valid macOS DMG artifact for ${fileName}.`);
  }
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
