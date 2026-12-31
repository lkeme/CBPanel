import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crashPackagedApp, createSmokeDirectory, killGroup, startPackagedApp, unpackAppImage } from "./packaged-app.mjs";

// The helpers serve the Linux and macOS smokes only, and the stand-ins below are shell scripts.
const posix = { skip: process.platform === "win32" };

// Starts its sidecar the way src-tauri/src/lib.rs does: port and token in the environment, stdin held open.
const SHELL = `
  const { spawn } = require("node:child_process");
  const path = require("node:path");
  if (process.env.CBPANEL_PORTABLE !== "1" || process.env.CBPANEL_RELEASE_SMOKE !== "1") throw new Error("smoke environment missing");
  spawn(process.execPath, [path.join(__dirname, "../libexec/CBPanel/cbpanel-sidecar")], { stdio: ["pipe", "ignore", "ignore"] });
  setInterval(() => {}, 1000);
`;
const SIDECAR = `
  require("node:http").createServer((request, response) => {
    response.statusCode = request.headers["x-cbpanel-token"] === process.env.CBPANEL_RELEASE_SMOKE_TOKEN ? 200 : 401;
    response.end("{}");
  }).listen(Number(process.env.CBPANEL_RELEASE_SMOKE_PORT), "127.0.0.1");
  if (!process.env.FAKE_SIDECAR_IGNORES_STDIN) process.stdin.on("end", () => process.exit(0)).resume();
`;

async function withAppImage(files: Record<string, string>, run: (appImage: string, directory: string) => Promise<void>) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-packaged-"));
  try {
    const source = path.join(directory, "source");
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(source, "usr", name === "cbpanel" ? "bin" : "libexec/CBPanel", name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content, "utf8");
    }
    await fs.writeFile(path.join(source, "AppRun"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/usr/bin/cbpanel"\n`, { mode: 0o755 });
    const appImage = path.join(directory, "fake.AppImage");
    await fs.writeFile(appImage, `#!/bin/sh\ntest "$1" = --appimage-extract && cp -R "${source}" squashfs-root\n`);
    const target = path.join(directory, "target");
    await fs.mkdir(target);
    await run(appImage, target);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("the smoke runs the shell inside the AppImage and sees its sidecar end with it", posix, async () => withAppImage({ cbpanel: SHELL, "cbpanel-sidecar": SIDECAR }, async (appImage, directory) => {
  const app = await unpackAppImage(appImage, directory);
  const port = await freePort();
  const child = await startPackagedApp(app, { port, token: "smoke" });
  try {
    await crashPackagedApp(child, { port, token: "smoke" });
  } finally {
    killGroup(child);
  }
}));

test("a sidecar that outlives the shell fails the smoke", posix, async () => withAppImage({ cbpanel: SHELL, "cbpanel-sidecar": SIDECAR }, async (appImage, directory) => {
  const app = await unpackAppImage(appImage, directory);
  const port = await freePort();
  const child = await startPackagedApp(app, { port, token: "smoke", env: { ...process.env, FAKE_SIDECAR_IGNORES_STDIN: "1" } });
  try {
    await assert.rejects(crashPackagedApp(child, { port, token: "smoke", limitMs: 500 }), /kept running/);
  } finally {
    killGroup(child);
  }
}));

test("a package without its sidecar, or whose shell exits, fails the smoke", posix, async () => {
  await withAppImage({ cbpanel: SHELL }, async (appImage, directory) => {
    await assert.rejects(unpackAppImage(appImage, directory), /does not contain cbpanel-sidecar/);
  });
  await withAppImage({ cbpanel: "console.error('no display'); process.exit(3);", "cbpanel-sidecar": SIDECAR }, async (appImage, directory) => {
    const app = await unpackAppImage(appImage, directory);
    await assert.rejects(startPackagedApp(app, { port: await freePort(), token: "smoke" }), /exited before its sidecar was ready \(3\)[\s\S]*no display/);
  });
});

// The sidecar exits at once when its data directory is behind a symbolic link. On macOS the default temp
// directory is, so every smoke there failed.
test("the smoke directory is not behind a symbolic link", posix, async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-smoke-dir-")));
  const previous = process.env.TMPDIR;
  try {
    await fs.mkdir(path.join(directory, "real"));
    await fs.symlink("real", path.join(directory, "link"));
    process.env.TMPDIR = path.join(directory, "link");
    const created = await createSmokeDirectory();
    assert.equal(path.dirname(created), path.join(directory, "real"));
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
