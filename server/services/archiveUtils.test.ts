import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { Zip, ZipDeflate, strToU8, unzipSync, zipSync } from "fflate";
import * as tar from "tar";

import {
  type ArchiveEntry,
  USER_ARCHIVE_LIMITS,
  extensionArchiveEntries,
  extractZipArchive,
  isSafeArchivePath,
  normalizeArchivePath,
  safeJoin,
  writeZipArchive,
} from "./archiveUtils";
import { ZipArchiveReader, ZipArchiveWriter } from "./zipArchive";

const UNSAFE = "Archive contains an unsafe path.";

/** Minimal ustar header, so a test can write entry names and types that tar.create would normalize away. */
function tarHeader(name: string, size: number, typeflag = "0", linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, 100, "utf8");
  block.write("0000777\0", 100, 8, "ascii");
  block.write("0000000\0", 108, 8, "ascii");
  block.write("0000000\0", 116, 8, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  block.write("00000000000\0", 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii");
  block.write(typeflag, 156, 1, "ascii");
  block.write(linkname.slice(0, 100), 157, 100, "utf8");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of block) checksum += byte;
  block.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

function tarFileEntry(name: string, body: string): Buffer {
  const data = Buffer.from(body, "utf8");
  return Buffer.concat([tarHeader(name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

async function tempDir(name: string): Promise<string> {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "cbp-archive-")), name);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await listFiles(path.join(root, entry.name), relative)));
    else found.push(relative);
  }
  return found.sort();
}

test("isSafeArchivePath accepts ordinary entry names", () => {
  for (const name of ["chrome.exe", "dir/file.txt", "locales/en-US.pak", "./chrome", "."]) {
    assert.equal(isSafeArchivePath(name), true, `expected ${name} to be accepted`);
  }
});

test("isSafeArchivePath treats a trailing slash as a directory marker, not an empty segment", () => {
  // Explorer, 7-Zip and `zip -r` all write explicit directory entries. Rejecting them made
  // extractZipArchive fail any third-party archive with a security-flavoured 400.
  for (const name of ["dir/", "nested/deep/dir/"]) {
    assert.equal(isSafeArchivePath(name), true, `expected ${name} to be accepted`);
  }
  assert.equal(normalizeArchivePath("dir/"), "dir/");
});

test("isSafeArchivePath rejects traversal, absolute and drive-qualified names", () => {
  const hostile = [
    "../escape",
    "a/../../b",
    "/abs/path",
    "C:/Windows/System32/x",
    // Drive-relative: not absolute, so path.isAbsolute misses it, but path.resolve would send it
    // to that drive's working directory.
    "c:evil.txt",
    // Interior empty segment is a malformed name rather than a directory marker.
    "dir//file",
    "",
  ];
  for (const name of hostile) {
    assert.equal(isSafeArchivePath(name), false, `expected ${name} to be rejected`);
  }
});

test("isSafeArchivePath rejects cross-platform ADS, device, control, and ambiguous segments", () => {
  for (const candidate of [
    "extensions/item/file.txt:secret",
    "extensions/CON/config.json",
    "extensions/item./manifest.json",
    "extensions/item /manifest.json",
    "extensions/./manifest.json",
    "extensions/item/manifest\u0000.json",
  ]) {
    assert.equal(isSafeArchivePath(candidate), false, candidate);
  }
});

test("safeJoin resolves inside the root and rejects anything that escapes it", () => {
  const root = path.resolve("/tmp/extract-root");

  assert.equal(safeJoin(root, "dir/file.txt", UNSAFE), path.resolve(root, "dir/file.txt"));
  assert.equal(safeJoin(root, ".", UNSAFE), root);

  for (const name of ["../sibling.txt", "/etc/passwd", "c:evil.txt"]) {
    assert.throws(() => safeJoin(root, name, UNSAFE), (error: Error & { status?: number }) => {
      assert.equal(error.message, UNSAFE);
      assert.equal(error.status, 400);
      return true;
    }, `expected ${name} to be rejected`);
  }
});

test("extractZipArchive accepts an archive that carries explicit directory entries", async () => {
  const root = await tempDir("with-dir-entries");
  const archive = path.join(root, "backup.cbpb");
  const outputDir = path.join(root, "out");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(
    archive,
    zipSync({
      "manifest.json": strToU8('{"kind":"cbpanel.appBackup"}'),
      "browser-data/": new Uint8Array(0),
      "browser-data/Default/": new Uint8Array(0),
      "browser-data/Default/Preferences": strToU8("{}"),
    }),
  );

  await extractZipArchive(archive, outputDir, UNSAFE);

  assert.deepEqual(await listFiles(outputDir), ["browser-data/Default/Preferences", "manifest.json"]);
});

test("extractZipArchive refuses an archive that tries to traverse out of the output directory", async () => {
  const root = await tempDir("traversal");
  const archive = path.join(root, "hostile.cbpb");
  const outputDir = path.join(root, "out");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(
    archive,
    zipSync({ "manifest.json": strToU8("{}"), "../escaped.txt": strToU8("pwned") }),
  );

  await assert.rejects(
    () => extractZipArchive(archive, outputDir, UNSAFE),
    (error: Error & { status?: number }) => {
      assert.equal(error.message, UNSAFE);
      assert.equal(error.status, 400);
      return true;
    },
  );
  assert.equal(
    await fs.access(path.join(root, "escaped.txt")).then(() => true, () => false),
    false,
    "the traversal target must not exist",
  );
});

/** The layout v1.0.24 wrote: no sizes in the local headers, a data descriptor after every entry. */
function legacyArchive(files: Record<string, Uint8Array>): Buffer {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    chunks.push(data);
  });
  for (const [name, bytes] of Object.entries(files)) {
    const file = new ZipDeflate(name, { level: 6 });
    zip.add(file);
    file.push(bytes, true);
  }
  zip.end();
  return Buffer.concat(chunks);
}

/** Shaped like a store CRX: several incompressible members, so its records survive the outer deflate verbatim. */
function nestedPackage(): Uint8Array {
  return zipSync(
    Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`icons/${index}.png`, new Uint8Array(randomBytes(30_000))])),
    { level: 0 },
  );
}

function memoryEntries(files: Record<string, Uint8Array>): ArchiveEntry[] {
  return Object.entries(files).map(([archivePath, bytes]) => ({ archivePath, bytes }));
}

test("a backup in the v1.0.24 layout that contains a nested package is extracted intact", async () => {
  const root = await tempDir("legacy-nested");
  const archive = path.join(root, "legacy.cbpb");
  const crx = nestedPackage();
  const planted = new Uint8Array(randomBytes(200_000));
  planted.set([0x50, 0x4b, 0x07, 0x08], 90_000);
  await fs.writeFile(archive, legacyArchive({
    "manifest.json": strToU8("{}"),
    "extension-artifacts/one/current.crx": crx,
    "browser-data/one/Cache_Data": planted,
    "browser-data/one/empty": new Uint8Array(),
  }));

  await extractZipArchive(archive, path.join(root, "out"), UNSAFE);

  assert.ok((await fs.readFile(path.join(root, "out/extension-artifacts/one/current.crx"))).equals(crx));
  assert.ok((await fs.readFile(path.join(root, "out/browser-data/one/Cache_Data"))).equals(planted));
  assert.equal((await fs.stat(path.join(root, "out/browser-data/one/empty"))).size, 0);
});

test("a v1.0.24 archive with more entries than its 16-bit counter still opens", async () => {
  const root = await tempDir("legacy-count");
  const archive = path.join(root, "many.cbpb");
  const files = Object.fromEntries(Array.from({ length: 66_000 }, (_, index) => [`f/${index}`, new Uint8Array()]));
  await fs.writeFile(archive, zipSync(files, { level: 0 }));
  const handle = await fs.open(archive, "r");
  try {
    assert.equal((await ZipArchiveReader.open(handle, () => undefined)).entries.length, 66_000);
  } finally {
    await handle.close();
  }
});

test("writeZipArchive output round-trips and is readable by an unrelated ZIP reader", async () => {
  const root = await tempDir("round-trip");
  const archive = path.join(root, "new.cbpb");
  const source = path.join(root, "source.bin");
  const body = randomBytes(700_000);
  await fs.writeFile(source, body);
  const crx = nestedPackage();

  await writeZipArchive(archive, [
    { archivePath: "browser-data/one/\u6570\u636e", filePath: source },
    ...memoryEntries({ "extension-artifacts/one/current.crx": crx, "empty": new Uint8Array() }),
  ], () => undefined);

  const read = unzipSync(await fs.readFile(archive));
  assert.ok(Buffer.from(read["browser-data/one/\u6570\u636e"]!).equals(body));
  await extractZipArchive(archive, path.join(root, "out"), UNSAFE);
  assert.ok((await fs.readFile(path.join(root, "out/browser-data/one/\u6570\u636e"))).equals(body));
  assert.ok((await fs.readFile(path.join(root, "out/extension-artifacts/one/current.crx"))).equals(crx));
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.includes(".tmp-")), []);
});

test("ZIP64 records are written and read back", async () => {
  const root = await tempDir("zip64");
  const archive = path.join(root, "wide.zip");
  const body = randomBytes(100_000);
  const output = await fs.open(archive, "wx");
  const writer = new ZipArchiveWriter(output, { forceZip64ForTesting: true });
  await writer.add("a/one", { bytes: body });
  await writer.add("a/two", { bytes: strToU8("two") });
  await writer.finish();
  await output.close();

  await extractZipArchive(archive, path.join(root, "out"), UNSAFE);

  assert.ok((await fs.readFile(path.join(root, "out/a/one"))).equals(body));
  assert.equal(await fs.readFile(path.join(root, "out/a/two"), "utf8"), "two");
});

test("a flipped bit anywhere in an entry is rejected instead of being extracted", async () => {
  const root = await tempDir("bit-flip");
  const archive = path.join(root, "flipped.cbpb");
  // Fixed content: a random one could put a flip on deflate padding, which changes nothing.
  const body = Buffer.concat(Array.from({ length: 3125 }, (_, index) => createHash("sha256").update(String(index)).digest()));
  const good = legacyArchive({ "manifest.json": strToU8("{}"), "browser-data/one/Cookies": body });
  for (let run = 0; run < 20; run += 1) {
    const damaged = Buffer.from(good);
    damaged[1000 + (run * 4800)]! ^= 1 << (run % 8);
    await fs.writeFile(archive, damaged);
    const outputDir = path.join(root, `out-${run}`);
    await assert.rejects(extractZipArchive(archive, outputDir, UNSAFE), (error: Error & { code?: string }) => {
      assert.equal(error.code, "ARCHIVE_INVALID");
      return true;
    });
    assert.equal((await listFiles(outputDir)).includes("browser-data/one/Cookies"), false);
  }
});

test("damaged, truncated and oversized archives fail without a stray rejection", async () => {
  const root = await tempDir("damaged");
  const archive = path.join(root, "damaged.cbpb");
  const good = legacyArchive(Object.fromEntries(
    Array.from({ length: 30 }, (_, index) => [`files/${index}`, new Uint8Array(randomBytes(40_000))]),
  ));
  const stray: unknown[] = [];
  const collect = (reason: unknown): void => {
    stray.push(reason);
  };
  process.on("unhandledRejection", collect);
  try {
    const garbled = Buffer.from(good);
    randomBytes(4096).copy(garbled, Math.floor(good.byteLength / 2));
    await fs.writeFile(archive, garbled);
    await assert.rejects(extractZipArchive(archive, path.join(root, "garbled"), UNSAFE), { code: "ARCHIVE_INVALID" });
    await fs.writeFile(archive, good.subarray(0, Math.floor(good.byteLength * 0.6)));
    await assert.rejects(extractZipArchive(archive, path.join(root, "truncated"), UNSAFE), { code: "ARCHIVE_INVALID" });
    await fs.writeFile(archive, good);
    await assert.rejects(
      extractZipArchive(archive, path.join(root, "oversized"), UNSAFE, { limits: { maxTotalExpandedBytes: 100_000 } }),
      { code: "ARCHIVE_RESOURCE_LIMIT" },
    );
    assert.deepEqual(await listFiles(path.join(root, "oversized")), [], "budgets are checked before anything is written");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", collect);
  }
  assert.deepEqual(stray, []);
});

test("extractZipArchive rejects link entries and overlapping entry data", async () => {
  const root = await tempDir("hostile-records");
  const archive = path.join(root, "hostile.cbpb");
  await fs.writeFile(archive, zipSync({ link: [strToU8("/etc/passwd"), { os: 3, attrs: 0o120777 << 16 }] }));
  await assert.rejects(extractZipArchive(archive, path.join(root, "link"), UNSAFE), { message: UNSAFE });

  const overlapping = Buffer.from(zipSync({ a: strToU8("aaaa"), b: strToU8("bbbb") }, { level: 0 }));
  const secondRecord = overlapping.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  overlapping.writeUInt32LE(0, secondRecord + 42);
  await fs.writeFile(archive, overlapping);
  await assert.rejects(extractZipArchive(archive, path.join(root, "overlap"), UNSAFE), { code: "ARCHIVE_INVALID" });
});

test("extractZipArchive refuses up front when the disk cannot hold the archive", async () => {
  const root = await tempDir("disk-space");
  const archive = path.join(root, "backup.cbpb");
  await writeZipArchive(archive, memoryEntries({ file: new Uint8Array(3_000_000) }), () => undefined);

  await assert.rejects(
    extractZipArchive(archive, path.join(root, "out"), UNSAFE, {
      limits: USER_ARCHIVE_LIMITS,
      readFreeBytes: async () => 1_000_000,
    }),
    { code: "ARCHIVE_DISK_SPACE_INSUFFICIENT", message: /3 MB needed, 1 MB available/ },
  );
  assert.deepEqual(await listFiles(path.join(root, "out")), []);
});

test("writeZipArchive refuses what extractZipArchive would refuse, and leaves nothing behind", async () => {
  const root = await tempDir("export-limits");
  const archive = path.join(root, "existing.cbpb");
  await fs.writeFile(archive, "earlier backup");
  const attempts: Array<[ArchiveEntry[], Parameters<typeof writeZipArchive>[3], RegExp]> = [
    [memoryEntries({ "profile/name:stream": strToU8("x") }), {}, /cannot be restored on every platform: profile\/name:stream/],
    [memoryEntries({ "a/File": strToU8("x"), "a/file": strToU8("y") }), {}, /side by side.*a\/file/],
    [memoryEntries({ a: strToU8("x"), b: strToU8("y") }), { limits: { maxEntries: 1 } }, /too many entries/],
    [memoryEntries({ a: new Uint8Array(2000) }), { limits: { maxFileExpandedBytes: 1000 } }, /extraction budget/],
    [memoryEntries({ a: new Uint8Array(randomBytes(2000)) }), { limits: { maxArchiveBytes: 1000 } }, /compressed-byte limit/],
    [[{ archivePath: "gone", filePath: path.join(root, "missing") }], {}, /ENOENT/],
  ];
  for (const [entries, options, message] of attempts) {
    await assert.rejects(writeZipArchive(archive, entries, () => undefined, options), { message });
  }
  assert.deepEqual(await fs.readdir(root), ["existing.cbpb"]);
  assert.equal(await fs.readFile(archive, "utf8"), "earlier backup");
});

test("an extension folder's entries leave out exactly the names writeZipArchive refuses", async (context) => {
  // Listed instead of written: no single file system holds all of these side by side.
  const names = ["File.js", "file.js", "con", "a:b", "back\\slash", "ok.js", ...Array.from({ length: 3 }, (_, index) => `dot${index}.`)];
  context.mock.method(fs, "readdir", async () => names.map((name) => ({ name, isDirectory: () => false, isFile: () => true })));
  const warnings: string[] = [];

  const entries = await extensionArchiveEntries("/extension", { id: "extension-1", name: "Linked" }, warnings);

  assert.deepEqual(entries.map((entry) => entry.archivePath), ["extensions/extension-1/File.js", "extensions/extension-1/ok.js"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /extension Linked.*"file\.js", "con", "a:b", "back\\\\slash", "dot0\." and 2 more\.$/);
});

test("an unwritable export destination rejects instead of raising an unhandled stream error", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const root = await tempDir("read-only");
  const source = path.join(root, "source.bin");
  await fs.writeFile(source, randomBytes(200_000));
  const entries = Array.from({ length: 20 }, (_, index) => ({ archivePath: `f/${index}`, filePath: source }));
  await fs.chmod(root, 0o555);
  try {
    await assert.rejects(
      writeZipArchive(path.join(root, "x.cbpb"), entries, () => undefined),
      { code: "EACCES" },
    );
  } finally {
    await fs.chmod(root, 0o755);
  }
});

test("writeZipArchive finishes each entry before the next instead of starting a worker per file", async () => {
  const root = await tempDir("sequential");
  let peakPorts = 0;
  const entries = memoryEntries(Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [`f/${index}`, new Uint8Array(randomBytes(8192))]),
  ));
  await writeZipArchive(path.join(root, "many.cbpb"), entries, () => {
    peakPorts = Math.max(peakPorts, process.getActiveResourcesInfo().filter((name) => /MessagePort|Worker/.test(name)).length);
  });
  assert.ok(peakPorts < 5, `expected no per-file workers, saw ${peakPorts}`);
});

// A path guard structurally cannot stop these: `link` and `link/payload.txt` are innocent names. What
// stops them is tar not writing through a link, which is an undocumented dependency of binaryService's
// extractTarArchive, so these two tests make it a contract that a tar upgrade would have to keep.
//
// They assert only that nothing lands outside the output directory. How tar gets there varies with
// platform privilege and must not be asserted: creating a symlink on Windows needs Developer Mode or
// elevation, so an unprivileged run sees the link entry fail and become a real directory, while a CI
// runner with the privilege sees the symlink created and the write through it withheld. Both are safe;
// only the resulting node type differs.
async function pathExistsForTest(target: string): Promise<boolean> {
  return fs.access(target).then(() => true, () => false);
}

test("tar does not write outside the output directory through a link entry in the archive", async () => {
  const root = await tempDir("tar-symlink-entry");
  const outputDir = path.join(root, "out");
  const outsideDir = path.join(root, "outside");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  const archive = path.join(root, "hostile.tar");
  await fs.writeFile(
    archive,
    Buffer.concat([
      tarHeader("link", 0, "2", outsideDir.replace(/\\/g, "/")),
      tarFileEntry("link/payload.txt", "must not land outside"),
      Buffer.alloc(1024),
    ]),
  );

  await tar.extract({ file: archive, cwd: outputDir });

  assert.deepEqual(await fs.readdir(outsideDir), [], "nothing may be written outside the output directory");
  assert.equal(await pathExistsForTest(path.join(outsideDir, "payload.txt")), false);
});

test("tar does not write outside the output directory through a link already sitting in the target", async () => {
  const root = await tempDir("tar-symlink-existing");
  const outputDir = path.join(root, "out");
  const outsideDir = path.join(root, "outside");
  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  // A junction, not a symlink: Windows creates those without elevation, so this variant — the output
  // path already being a link out of the tree — is reachable on every runner.
  await fs.symlink(outsideDir, path.join(outputDir, "link"), "junction");

  const archive = path.join(root, "hostile.tar");
  await fs.writeFile(
    archive,
    Buffer.concat([tarFileEntry("link/payload.txt", "must not land outside"), Buffer.alloc(1024)]),
  );

  await tar.extract({ file: archive, cwd: outputDir });

  assert.deepEqual(await fs.readdir(outsideDir), [], "nothing may be written outside the output directory");
  assert.equal(await pathExistsForTest(path.join(outsideDir, "payload.txt")), false);
});
