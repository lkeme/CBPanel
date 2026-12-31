import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { XrayInstanceFiles } from "./xrayInstanceFiles";

test("the engine log is bounded, keeps the newest output and is complete once disposed", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-xray-files-"));
  try {
    const files = await new XrayInstanceFiles(root).open("env/1", { logLimit: 1_000 });
    for (let index = 0; index < 200; index += 1) {
      files.appendLog(`line ${String(index).padStart(4, "0")}\n`);
      if (index % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await files.dispose();
    const directory = path.join(root, "env_1");
    const names = (await fs.readdir(directory)).sort();
    assert.deepEqual(names, ["xray.log", "xray.log.1"]);
    for (const name of names) assert.ok((await fs.stat(path.join(directory, name))).size <= 1_000, name);
    assert.ok((await fs.readFile(path.join(directory, "xray.log"), "utf8")).endsWith("line 0199\n"));

    files.appendLog("late output");
    await files.dispose();
    assert.equal((await fs.readFile(path.join(directory, "xray.log"), "utf8")).includes("late"), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("disposing a temporary set waits for its log and removes the directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-xray-files-"));
  try {
    const files = await new XrayInstanceFiles(root).open("check:1", { temporary: true });
    await files.writeConfig({ secret: true });
    files.appendLog("pending");
    await files.dispose();
    assert.deepEqual(await fs.readdir(root), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
