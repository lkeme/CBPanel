import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserDataArchiveEntries } from "./browserDataArchive";

test("only caches at the places Chromium keeps them are left out of a browser data archive", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbp-browser-data-"));
  const kept = [
    "Local State",
    "Default/Preferences",
    "Default/Cookies",
    "Default/Service Worker/CacheStorage/site/entry",
    "Default/Service Worker/ScriptCache/index",
    "Default/IndexedDB/https_example.com_0.indexeddb.leveldb/Cache/000001.ldb",
    "Default/Extensions/abc/1.0/Cache/data.js",
    // Not a profile directory, so nothing is known about what its Cache holds.
    "Downloads/Cache/report.pdf",
    "Cache/not-a-profile-cache",
    "Work/Preferences",
  ];
  const dropped = [
    "ShaderCache/data_0",
    "GrShaderCache/data_0",
    "GraphiteDawnCache/data_0",
    "Default/Cache/Cache_Data/data_1",
    "Default/Code Cache/js/index",
    "Default/GPUCache/data_0",
    "Profile 2/Cache/Cache_Data/data_1",
    "Work/Cache/Cache_Data/data_1",
  ];
  for (const file of [...kept, ...dropped]) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), file);
  }

  const entries = await browserDataArchiveEntries(root, "browser-data/one");

  assert.deepEqual(
    entries.map((entry) => entry.archivePath).sort(),
    kept.map((file) => `browser-data/one/${file}`).sort(),
  );
  await fs.rm(root, { recursive: true, force: true });
});
