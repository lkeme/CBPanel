// Unpacks and runs the application inside a finished Linux or macOS release artifact, so that a release
// smoke covers what users start: the bundled shell, its lookup of the bundled sidecar, and the sidecar
// after the bundler has processed it.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LINUX_SIDECAR_DIRECTORY } from "./release-target.mjs";

const SHELL_NAME = "cbpanel";
const SIDECAR_NAME = "cbpanel-sidecar";
const START_LIMIT_MS = 90_000;
// Covers a graceful shutdown without running browsers.
const SIDECAR_STOP_LIMIT_MS = 20_000;

/**
 * Creates the directory a smoke unpacks its package into. The packaged app keeps its data in there, and the
 * sidecar refuses a data directory behind a symbolic link, which the default macOS temp directory is.
 */
export async function createSmokeDirectory() {
  return fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "cbpanel-release-smoke-"));
}

/** Unpacks an AppImage below `directory` without needing FUSE. */
export async function unpackAppImage(appImagePath, directory) {
  await fs.chmod(appImagePath, 0o755);
  execFileSync(appImagePath, ["--appimage-extract"], { cwd: directory, stdio: "ignore" });
  const appDir = path.join(directory, "squashfs-root");
  return packagedApp({
    binaryDirectory: path.join(appDir, "usr", "bin"),
    sidecarDirectory: path.join(appDir, LINUX_SIDECAR_DIRECTORY),
    launcher: path.join(appDir, "AppRun"),
  });
}

/** Copies the application out of a DMG, which is mounted read-only and only for the copy. */
export async function unpackDmg(dmgPath, directory) {
  const mountPoint = path.join(directory, "dmg");
  await fs.mkdir(mountPoint);
  execFileSync("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, dmgPath], { stdio: "ignore" });
  let appName;
  try {
    appName = (await fs.readdir(mountPoint)).find((entry) => entry.endsWith(".app"));
    if (!appName) throw new Error(`${path.basename(dmgPath)} does not contain an application.`);
    execFileSync("cp", ["-R", path.join(mountPoint, appName), directory]);
  } finally {
    execFileSync("hdiutil", ["detach", "-force", mountPoint], { stdio: "ignore" });
  }
  const binaryDirectory = path.join(directory, appName, "Contents", "MacOS");
  return packagedApp({ binaryDirectory, sidecarDirectory: binaryDirectory, launcher: path.join(binaryDirectory, SHELL_NAME) });
}

async function packagedApp({ binaryDirectory, sidecarDirectory, launcher }) {
  const sidecars = await fs.readdir(sidecarDirectory).catch(() => []);
  if (!sidecars.includes(SIDECAR_NAME)) {
    throw new Error(`The package does not contain ${SIDECAR_NAME} in ${sidecarDirectory}: ${sidecars.join(", ")}`);
  }
  const entries = await fs.readdir(binaryDirectory);
  if (!entries.includes(SHELL_NAME)) {
    throw new Error(`The package does not contain the ${SHELL_NAME} executable: ${entries.join(", ")}`);
  }
  return { binaryDirectory, launcher };
}

/** Starts the unpacked application on a fixed port and token and waits until its sidecar answers. */
export async function startPackagedApp(app, { port, token, env = process.env }) {
  let output = "";
  const child = spawn(app.launcher, [], {
    cwd: app.binaryDirectory,
    env: {
      ...env,
      // Keeps the data directory inside the unpacked copy.
      CBPANEL_PORTABLE: "1",
      CBPANEL_RELEASE_SMOKE: "1",
      CBPANEL_RELEASE_SMOKE_PORT: String(port),
      CBPANEL_RELEASE_SMOKE_TOKEN: token,
    },
    // A process group of its own, so cleaning up reaches everything the shell started.
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { output = `${output}${chunk}`.slice(-4_000); });
  let spawnError;
  child.once("error", (error) => { spawnError = error; });

  const describe = async (reason) => {
    const log = await fs.readFile(path.join(app.binaryDirectory, "portable-data", "logs", "sidecar.log"), "utf8").catch(() => "");
    return new Error([
      reason,
      output.trim() && `Shell output:\n${output.trim()}`,
      log.trim() && `Sidecar output:\n${log.trim().slice(-4_000)}`,
    ].filter(Boolean).join("\n"));
  };
  const deadline = Date.now() + START_LIMIT_MS;
  while (!(await answers(port, token))) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      killGroup(child);
      throw await describe(`The packaged app exited before its sidecar was ready (${child.exitCode ?? child.signalCode}).`);
    }
    if (Date.now() >= deadline) {
      killGroup(child);
      throw await describe(`The packaged sidecar did not become ready within ${START_LIMIT_MS / 1000} s.`);
    }
    await sleep(250);
  }
  return child;
}

/** Ends the shell the way a crash does; the sidecar has to notice by itself. */
export async function crashPackagedApp(child, { port, token, limitMs = SIDECAR_STOP_LIMIT_MS }) {
  child.kill("SIGKILL");
  const deadline = Date.now() + limitMs;
  while (await answers(port, token)) {
    if (Date.now() >= deadline) throw new Error("The sidecar kept running after the packaged shell was killed.");
    await sleep(200);
  }
}

export function killGroup(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Nothing of the group is left.
  }
}

/** Provides an X display on machines without one. Returns the environment to use and a stop function. */
export async function withDisplay(env = process.env) {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return { env, stop: () => {} };
  const server = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  const display = await new Promise((resolve, reject) => {
    server.once("error", (error) => reject(new Error(`The Linux smoke needs a display or Xvfb: ${error.message}`)));
    server.once("exit", (code) => reject(new Error(`Xvfb exited with code ${code}.`)));
    server.stdio[3].once("data", (chunk) => resolve(String(chunk).trim()));
  });
  return { env: { ...env, DISPLAY: `:${display}` }, stop: () => server.kill() };
}

async function answers(port, token) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/desktop/runtime`, {
      headers: { "X-CBPanel-Token": token },
      signal: AbortSignal.timeout(5_000),
    });
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
