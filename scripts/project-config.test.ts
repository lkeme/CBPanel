import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { LINUX_SIDECAR_DIRECTORY, releaseBundleConfig } from "./release-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => fs.readFile(path.join(ROOT, relative), "utf8");

// Unquoted, `**` is expanded by the shell npm uses on macOS and Linux, where it matches a single directory
// level: a third of the test files were silently left out there.
test("npm test hands its patterns to Node unexpanded", async () => {
  const { scripts } = JSON.parse(await read("package.json")) as { scripts: Record<string, string> };
  const patterns = scripts.test.match(/\S*\*\S*/g) ?? [];
  assert.ok(patterns.length >= 3);
  for (const pattern of patterns) assert.match(pattern, /^"[^"]+"$/);
});

test("both READMEs state the Rust version the crate requires", async () => {
  const required = /^rust-version = "([\d.]+)"$/m.exec(await read("src-tauri/Cargo.toml"))?.[1];
  assert.ok(required);
  for (const readme of ["README.md", "README.zh-CN.md"]) {
    assert.deepEqual([...(await read(readme)).matchAll(/Rust (\d+\.\d+\.\d+)/g)].map((match) => match[1]), [required], readme);
  }
});

test("workflows follow major action releases and the stable Rust toolchain", async () => {
  for (const workflow of await fs.readdir(path.join(ROOT, ".github", "workflows"))) {
    const { jobs } = parseYaml(await read(path.join(".github", "workflows", workflow))) as {
      jobs: Record<string, { steps?: { uses?: string }[] }>;
    };
    for (const job of Object.values(jobs)) {
      for (const { uses } of job.steps ?? []) {
        if (!uses || uses.startsWith("./")) continue;
        const expected = uses.startsWith("dtolnay/rust-toolchain@") ? /@stable$/ : /@v\d+$/;
        assert.match(uses, expected, `${workflow}: ${uses}`);
      }
    }
  }
});

// linuxdeploy rewrites ELF files in usr/bin and usr/lib, which breaks a sidecar built by pkg.
test("the AppImage keeps the sidecar where linuxdeploy leaves it alone and the shell finds it", async () => {
  const input = { sidecarBase: "../sidecars/cbpanel-sidecar", sidecarPath: "/repo/sidecars/cbpanel-sidecar-x86_64-unknown-linux-gnu" };
  const linux = releaseBundleConfig("linux", input);
  assert.equal("externalBin" in linux, false);
  assert.deepEqual(linux.linux?.appimage.files, { [`/${LINUX_SIDECAR_DIRECTORY}/cbpanel-sidecar`]: input.sidecarPath });
  assert.doesNotMatch(LINUX_SIDECAR_DIRECTORY, /^usr\/(?:bin|lib)(?:\/|$)/);
  const fromExecutable = path.posix.relative("usr/bin", LINUX_SIDECAR_DIRECTORY);
  assert.ok((await read("src-tauri/src/lib.rs")).includes(`exe_dir.join("${fromExecutable}")`));

  assert.deepEqual(releaseBundleConfig("macos", input), { externalBin: [input.sidecarBase], targets: ["app", "dmg"] });
  assert.deepEqual(releaseBundleConfig("windows", input), { externalBin: [input.sidecarBase], targets: ["nsis"] });
});
