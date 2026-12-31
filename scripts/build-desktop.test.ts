import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "build-desktop.mjs");

/** Runs the script in a directory whose Tauri CLI only reports its arguments. */
async function build(env: Record<string, string>) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-build-"));
  try {
    const cli = path.join(directory, "node_modules", "@tauri-apps", "cli");
    await fs.mkdir(cli, { recursive: true });
    await fs.writeFile(path.join(cli, "tauri.js"), "console.log('tauri ' + process.argv.slice(2).join(' '));", "utf8");
    return spawnSync(process.execPath, [SCRIPT, "--no-bundle"], {
      cwd: directory,
      env: { ...process.env, CBPANEL_ALLOW_NON_MSVC: "", CBPANEL_RUSTC: "", ...env },
      encoding: "utf8",
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// The opt-out skips the toolchain check. It used to skip the build as well and still report success.
test("CBPANEL_ALLOW_NON_MSVC=1 still builds", async () => {
  const result = await build({ CBPANEL_ALLOW_NON_MSVC: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /tauri build --no-bundle/);
});
