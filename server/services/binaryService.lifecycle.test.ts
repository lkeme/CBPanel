import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { zipSync, type Zippable } from "fflate";
import * as tar from "tar";
import { type AppSettingsPatch, mergeSettings, normalizeSettings } from "../../src/shared/settings";
import { BinaryService, type CloakBrowserModule } from "./binaryService";
import { applyGithubMirrorFetch, restoreGithubMirrorFetch } from "./githubMirrorFetch";

const V1 = "156.0.8078.47.1";
const V2 = "156.0.8078.47.2";
const PINNED = "155.0.8059.39.1";
const executable = process.platform === "win32" ? "chrome.exe" : process.platform === "darwin" ? "Chromium.app/Contents/MacOS/Chromium" : "chrome";
const text = (value: string) => new TextEncoder().encode(value);

// The SDK's own build and marker lookup over a temporary cache; only the download and the license
// server are replaced, so what these tests call "in use" is what the real wrapper would launch.
async function fixture(t: TestContext) {
  const sdk = await import("cloakbrowser");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-lifecycle-"));
  const env = Object.entries(process.env).filter(([key]) => key.startsWith("CLOAKBROWSER_"));
  const clearEnv = () => { for (const key of Object.keys(process.env)) if (key.startsWith("CLOAKBROWSER_")) delete process.env[key]; };
  clearEnv();
  t.after(async () => {
    clearEnv();
    for (const [key, value] of env) process.env[key] = value;
    await fs.rm(root, { recursive: true, force: true });
  });
  const cache = path.join(root, "cloakbrowser-cache");
  const platform = sdk.binaryInfo().platform;
  const assetPlatform = platform.replace(/^darwin-/, "macos-");
  const privateRoot = path.join(`${cache}-private`, platform);
  const state = {
    settings: normalizeSettings({ binary: { licenseKey: "cb_fixture", privateRepositoryUrl: "https://github.com/example/private-core" } }),
    sessions: false,
    saveFailure: undefined as Error | undefined,
    latest: V2,
    valid: true,
    validations: 0,
    versionGate: undefined as Promise<void> | undefined,
    onDownload: undefined as (() => Promise<void>) | undefined,
    mirrorPrefix: undefined as string | undefined,
    privateArchive: zipSync({ [`build/${executable}`]: text("private fixture") }),
  };
  const directoryOf = (version: string) => path.join(cache, `chromium-${version}-pro`);
  const seed = async (version: string) => {
    const file = path.join(directoryOf(version), executable);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `fixture ${version}`, { mode: 0o755 });
    return file;
  };
  const markerPath = path.join(cache, `latest_pro_version_${platform}`);
  const service = new BinaryService({
    dataDir: root,
    portable: false,
    readSettings: async () => state.settings,
    saveSettings: async (patch) => {
      if (state.saveFailure) throw state.saveFailure;
      return (state.settings = mergeSettings(state.settings, patch));
    },
    hasActiveSessions: () => state.sessions,
    readPrivateToken: async () => "fixture-token",
    readExecutableVersion: async () => V1,
    resolveMirrorPrefix: async () => state.mirrorPrefix,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("cloakbrowser.dev/api/download/version")) { await state.versionGate; return Response.json({ version: state.latest }); }
      if (url.includes("/releases?")) return Response.json([{ id: 1, name: `Core ${V1} (VERIFIED)`, assets: [{ id: 10, name: `cloakbrowser-${assetPlatform}.zip` }, { id: 11, name: "SHA256SUMS" }] }]);
      if (url.endsWith("/11")) return new Response(`${createHash("sha256").update(state.privateArchive).digest("hex")}  cloakbrowser-${assetPlatform}.zip\n`);
      if (url.endsWith("/10")) return new Response(state.privateArchive as BodyInit);
      throw new Error(`Unexpected fixture request: ${url}`);
    }) as typeof fetch,
    loadCloakBrowser: async () => ({
      ...sdk,
      validateLicense: async () => { state.validations += 1; return { valid: state.valid, plan: "solo", expires: null }; },
      ensureBinary: async () => {
        if (process.env.CLOAKBROWSER_BINARY_PATH) return process.env.CLOAKBROWSER_BINARY_PATH;
        await state.onDownload?.();
        const file = await seed(state.latest);
        await fs.writeFile(markerPath, state.latest);
        return file;
      },
    } as CloakBrowserModule),
  });
  const importArchive = async (entries: Zippable, version = V1, options: Parameters<BinaryService["installImportZip"]>[1] = { targetChannel: "official" }) => {
    const archive = path.join(root, `chromium-v${version}-pro.zip`);
    await fs.writeFile(archive, zipSync(entries));
    return service.installImportZip(archive, options);
  };
  return {
    cache, directoryOf, importArchive, markerPath, platform, privateRoot, root, seed, service, state,
    importVersion: (version: string) => importArchive({ [`core/${executable}`]: text(`fixture ${version}`) }, version),
    builds: async () => (await fs.readdir(cache)).filter((name) => name.startsWith("chromium-")).sort(),
    patch: (patch: AppSettingsPatch) => { state.settings = mergeSettings(state.settings, patch); },
  };
}

async function updateOverAnImportWhileBrowsing(f: Awaited<ReturnType<typeof fixture>>) {
  await f.importVersion(V1);
  await f.service.activateChannel("official", "online");
  f.state.sessions = true;
  assert.equal((await f.service.update()).version, V2);
  f.state.sessions = false;
  assert.deepEqual(await f.builds(), [`chromium-${V1}-pro`, `chromium-${V2}-pro`], "the session deferred the prune");
}

test("clearing the cache keeps the updated build that launches, not the import it replaced", async (t) => {
  const f = await fixture(t);
  await updateOverAnImportWhileBrowsing(f);
  assert.equal((await f.service.readPublicInfo()).core.channels.official.version, V2);

  const { info } = await f.service.clearCache();

  assert.equal(info.version, V2);
  assert.equal(info.installed, true);
  assert.deepEqual(await f.builds(), [`chromium-${V2}-pro`]);
});

test("activating the official channel again does not downgrade to an earlier import", async (t) => {
  const f = await fixture(t);
  await updateOverAnImportWhileBrowsing(f);
  // The record 1.0.24 left behind: no pending flag, and older than the marker the update wrote.
  const record = path.join(f.cache, "cbpanel-prepared.json");
  await fs.writeFile(record, JSON.stringify({ channel: "official", mode: "offline", version: V1 }));
  const before = new Date(Date.now() - 60_000);
  await fs.utimes(record, before, before);

  const { info } = await f.service.activateChannel("official", "online");

  assert.equal(info.version, V2);
  assert.deepEqual(await f.builds(), [`chromium-${V2}-pro`]);
});

test("clearing keeps both the running build and an import still waiting for its activation", async (t) => {
  const f = await fixture(t);
  await f.seed(PINNED);
  await f.importVersion(V1);
  await f.seed(PINNED);
  f.state.sessions = true;
  assert.equal((await f.importVersion(V2)).pendingActivation, true);
  f.state.sessions = false;

  await f.service.clearCache();

  assert.deepEqual(await f.builds(), [`chromium-${V1}-pro`, `chromium-${V2}-pro`]);
  assert.equal((await f.service.readInfo()).version, V1);
  assert.equal((await f.service.activateChannel("official", "offline")).info.version, V2);
});

test("an import that 1.0.24 left waiting for its activation is still the one activated", async (t) => {
  const f = await fixture(t);
  await f.importVersion(V1);
  await f.seed(V2);
  await fs.writeFile(path.join(f.cache, "cbpanel-prepared.json"), JSON.stringify({ channel: "official", mode: "offline", version: V2 }));
  const before = new Date(Date.now() - 60_000);
  await fs.utimes(f.markerPath, before, before);

  assert.equal((await f.service.readPublicInfo()).core.channels.official.version, V2);
  assert.equal((await f.service.activateChannel("official", "offline")).info.version, V2);
});

// 1.0.24 wrote no pending flag, so which of the marker and the record is newer has to survive a rollback.
test("a failed operation does not change what a 1.0.24 import record means", async (t) => {
  const plant = async (f: Awaited<ReturnType<typeof fixture>>, newer: "marker" | "record") => {
    await f.importVersion(V1);
    await f.seed(V2);
    const record = path.join(f.cache, "cbpanel-prepared.json");
    await fs.writeFile(f.markerPath, newer === "marker" ? V2 : V1);
    await fs.writeFile(record, JSON.stringify({ channel: "official", mode: "offline", version: newer === "marker" ? V1 : V2 }));
    // As close together as an activation writes them, and with a fraction of a millisecond in both.
    const seconds = 1_700_000_000;
    await fs.utimes(newer === "marker" ? record : f.markerPath, seconds + 0.0102, seconds + 0.0102);
    await fs.utimes(newer === "marker" ? f.markerPath : record, seconds + 0.0108, seconds + 0.0108);
    f.patch({ binary: { coreChannelMode: "online" } });
    assert.equal((await f.service.readPublicInfo()).core.channels.official.version, V2);
  };
  for (const newer of ["marker", "record"] as const) {
    await t.test(`import, ${newer} newer`, async (t) => {
      const f = await fixture(t);
      await plant(f, newer);
      f.state.saveFailure = new Error("settings are read-only");
      await assert.rejects(f.importVersion("156.0.8078.47.3"), /read-only/);
      f.state.saveFailure = undefined;
      assert.equal((await f.service.readPublicInfo()).core.channels.official.version, V2);
      assert.equal((await f.service.activateChannel("official", "online")).info.version, V2);
      assert.deepEqual(await f.builds(), [`chromium-${V2}-pro`]);
    });
    await t.test(`activation, ${newer} newer`, async (t) => {
      const f = await fixture(t);
      await plant(f, newer);
      f.state.saveFailure = new Error("settings are read-only");
      await assert.rejects(f.service.activateChannel("official", "offline"), /read-only/);
      f.state.saveFailure = undefined;
      assert.equal((await f.service.readPublicInfo()).core.channels.official.version, V2);
    });
  }
});

test("clearing an offline official channel keeps the running build next to a suspended online pin", async (t) => {
  const f = await fixture(t);
  await f.importVersion(V1);
  await f.seed(PINNED);
  await f.seed(V2);
  f.patch({ binary: { browserVersionMode: "pinned", pinnedBrowserVersion: PINNED } });

  const { info } = await f.service.clearCache();

  assert.equal(info.version, V1);
  assert.equal(info.installed, true);
  assert.deepEqual(await f.builds(), [`chromium-${PINNED}-pro`, `chromium-${V1}-pro`]);
});

test("a status read during an official update cannot put the private executable back", async (t) => {
  const f = await fixture(t);
  await f.service.installPrivateRelease(undefined, {}, { activate: true });
  const privateExecutable = process.env.CLOAKBROWSER_BINARY_PATH;
  assert.ok(privateExecutable?.startsWith(f.privateRoot));
  let open!: () => void, reached!: () => void;
  const downloading = new Promise<void>((resolve) => { reached = resolve; });
  f.state.versionGate = new Promise<void>((resolve) => { open = resolve; });
  let duringDownload: string | undefined;
  let release!: () => void;
  const downloadGate = new Promise<void>((resolve) => { release = resolve; });
  f.state.onDownload = async () => { reached(); await downloadGate; duringDownload = process.env.CLOAKBROWSER_AUTO_UPDATE; };
  f.state.sessions = true;

  const updating = f.service.update({ targetChannel: "official" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const polled = await f.service.readPublicInfo();
  open();
  await downloading;
  await f.service.readPublicInfo();
  release();
  const result = await updating;

  assert.equal(result.target.version, V2);
  assert.equal(duringDownload, "true", "the explicit update keeps its own flag for the whole download");
  assert.equal(polled.core.channel, "private");
  assert.equal(polled.core.env.find((row) => row.key === "CLOAKBROWSER_BINARY_PATH")?.value, privateExecutable);
  assert.equal(process.env.CLOAKBROWSER_BINARY_PATH, privateExecutable, "the running channel's env is back afterwards");
});

test("an import publishes the directory that holds the executable, whatever sits beside it", async (t) => {
  for (const [name, entries] of [
    ["readme", { "README.txt": text("notes"), [`core/${executable}`]: text("reimported") }],
    ["finder", { "__MACOSX/core/._x": text("junk"), [`core/${executable}`]: text("reimported") }],
    ["nested", { [`outer/core/${executable}`]: text("reimported"), "outer/notes.txt": text("notes") }],
  ] as Array<[string, Zippable]>) await t.test(name, async (t) => {
    const f = await fixture(t);
    await f.importVersion(V1);

    const { info } = await f.importArchive(entries);

    assert.equal(info.installed, true);
    assert.equal(info.version, V1);
    assert.equal(await fs.readFile(path.join(f.directoryOf(V1), executable), "utf8"), "reimported");
    assert.deepEqual((await fs.readdir(f.directoryOf(V1))).sort(), [executable.split("/")[0], "cbpanel-import.json"].sort());
    assert.deepEqual((await fs.readdir(f.cache)).filter((entry) => entry.startsWith("import-staging-") || entry.includes("replacing")), []);
  });
});

test("an import without an executable where the core looks for it leaves the working build alone", async (t) => {
  const f = await fixture(t);
  await f.importVersion(V1);
  await assert.rejects(f.importArchive({ "core/readme.txt": text("no browser here") }), /does not contain a Chromium executable/);
  assert.equal(await fs.readFile(path.join(f.directoryOf(V1), executable), "utf8"), `fixture ${V1}`);
  assert.equal((await f.service.readInfo()).installed, true);
});

test("a renewed key is asked about again by every explicit action and by a launch", async (t) => {
  for (const action of ["install", "update", "check", "launch"] as const) await t.test(action, async (t) => {
    const f = await fixture(t);
    f.state.valid = false;
    await assert.rejects(f.service.install(), { code: "BROWSER_CORE_LICENSE_INVALID" });
    assert.equal((await f.service.readInfo()).licenseValid, false);
    f.state.valid = true;

    if (action === "check") assert.equal((await f.service.checkUpdate()).update.errorCode, undefined);
    else if (action === "launch") assert.equal((await f.service.readLaunchInfo()).licenseValid, true);
    else await f.service[action]();

    assert.equal((await f.service.readInfo()).licenseValid, true);
    const validations = f.state.validations;
    await f.service.checkUpdate();
    await f.service.readLaunchInfo();
    assert.equal(f.state.validations, validations, "a valid verdict is still reused");
  });
});

test("polled reads ask about a rejected key again after a minute, not on every poll", async (t) => {
  const f = await fixture(t);
  f.state.valid = false;
  await assert.rejects(f.service.install(), { code: "BROWSER_CORE_LICENSE_INVALID" });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  await f.service.readPublicInfo();
  await settle();
  assert.equal(f.state.validations, 1);
  f.state.valid = true;
  const later = Date.now() + 61_000;
  t.mock.method(Date, "now", () => later);
  await f.service.readPublicInfo();
  await settle();
  assert.equal((await f.service.readInfo()).licenseValid, true);
});

test("a rejection from before offline mode does not block launches of an imported core", async (t) => {
  const f = await fixture(t);
  f.state.valid = false;
  await f.service.checkUpdate();
  assert.equal((await f.service.readLaunchInfo()).licenseValid, false);

  await f.importVersion(V1);

  const info = await f.service.readPublicInfo();
  assert.equal(info.core.channelMode, "offline");
  assert.equal(info.core.license.valid, undefined);
  assert.equal(info.core.officialLicense.valid, undefined);
  const validations = f.state.validations;
  const launch = await f.service.readLaunchInfo();
  assert.equal(launch.licenseValid, undefined);
  assert.equal(launch.licenseRequired, false);
  assert.equal(f.state.validations, validations, "offline mode still asks no license server");

  await f.service.activateChannel("official", "online");
  assert.equal((await f.service.readLaunchInfo()).licenseValid, false, "back online the rejection counts again");
});

const unix = (mode: number) => ({ os: 3, attrs: (mode << 16) >>> 0 });

test("a zip keeps its symbolic links and executable bits", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const entries: Zippable = {
    [`core/${executable}`]: [text("fixture"), unix(0o100755)],
    "core/lib/versions/1/helper": [text("helper"), unix(0o100755)],
    "core/lib/versions/1/data": [text("data"), unix(0o100644)],
    "core/lib/versions/current": [text("1"), unix(0o120755)],
    "core/lib/helper": [text("versions/current/helper"), unix(0o120755)],
  };
  const assertTree = async (build: string) => {
    assert.equal(await fs.readlink(path.join(build, "lib/versions/current")), "1");
    assert.equal(await fs.readFile(path.join(build, "lib/helper"), "utf8"), "helper");
    assert.equal((await fs.stat(path.join(build, "lib/versions/1/helper"))).mode & 0o111, 0o111);
    assert.equal((await fs.stat(path.join(build, "lib/versions/1/data"))).mode & 0o111, 0);
  };
  await f.importArchive(entries);
  await assertTree(f.directoryOf(V1));
  f.state.privateArchive = zipSync(entries);
  await f.service.installPrivateRelease();
  await assertTree(path.join(f.privateRoot, V1));
});

test("a tar extracts the same tree wherever it lists its links", { skip: process.platform === "win32" }, async (t) => {
  const framework = "core/lib/Chromium.framework";
  const links: Array<[string, string]> = [
    [`${framework}/Versions/Current`, "A"],
    [`${framework}/Helper`, "Versions/Current/Helper"],
    [`${framework}/Resources`, "Versions/Current/Resources"],
  ];
  const files = [`core/${executable}`, `${framework}/Versions/A/Helper`, `${framework}/Versions/A/Resources/data`];
  for (const [name, order] of [
    ["Versions/Current first", [...links.map(([link]) => link), ...files]],
    ["Versions/Current last", [...files, ...links.map(([link]) => link).reverse()]],
  ] as Array<[string, string[]]>) await t.test(name, async (t) => {
    const f = await fixture(t);
    const source = path.join(f.root, "source");
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
      await fs.writeFile(path.join(source, file), path.basename(file), { mode: 0o755 });
    }
    for (const [link, target] of links) await fs.symlink(target, path.join(source, link));
    const archive = path.join(f.root, `chromium-v${V1}-pro.tar.gz`);
    await tar.create({ file: archive, cwd: source, gzip: true }, order);

    const { info } = await f.service.installImportZip(archive, { targetChannel: "official" });

    assert.equal(info.installed, true);
    const installed = path.join(f.directoryOf(V1), "lib/Chromium.framework");
    for (const [link, target] of links) assert.equal(await fs.readlink(path.join(installed, link.slice(framework.length + 1))), target);
    assert.equal(await fs.readFile(path.join(installed, "Helper"), "utf8"), "Helper");
    assert.equal(await fs.readFile(path.join(installed, "Resources/data"), "utf8"), "data");
  });
});

test("clearing quarantine does not reach through a link beside the build", { skip: process.platform !== "darwin" }, async (t) => {
  const f = await fixture(t);
  const xattr = (...args: string[]) => promisify(execFile)("xattr", args);
  const outside = path.join(f.root, "outside.txt");
  await fs.writeFile(outside, "not ours");
  await xattr("-w", "com.apple.quarantine", "0081;00000000;Fixture;", outside);

  const { info } = await f.importArchive({
    [`core/${executable}`]: [text("fixture"), unix(0o100755)],
    beside: [text(outside), unix(0o120755)],
  });

  assert.equal(info.installed, true);
  assert.match((await xattr(outside)).stdout, /com\.apple\.quarantine/);
});

test("a package holding a link out of its own tree is refused and the working build survives", { skip: process.platform === "win32" }, async (t) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const cases: Array<[string, Record<string, string>]> = [
    ["absolute", { "core/link": outside }],
    ["parent", { "core/lib/link": "../../../elsewhere" }],
    // Contained when read as text, but `hop` is a link to the root, so its parent is outside.
    ["through another link", { "core/lib/deep/hop": "../..", "core/lib/deep/link": "hop/../elsewhere" }],
    // Inside the archive, outside the build that is published from it.
    ["beside the build", { "core/link": "../notes.txt" }],
    ["loop", { "core/a": "b", "core/b": "a" }],
  ];
  for (const [name, links] of cases) for (const kind of ["zip", "tar"] as const) await t.test(`${name} (${kind})`, async (t) => {
    const f = await fixture(t);
    await f.importVersion(V1);
    const files = { "notes.txt": "notes", [`core/${executable}`]: "replacement" };
    let archive: string;
    if (kind === "zip") {
      archive = path.join(f.root, `chromium-v${V1}-pro.zip`);
      await fs.writeFile(archive, zipSync({
        ...Object.fromEntries(Object.entries(files).map(([file, content]) => [file, [text(content), unix(0o100755)]])),
        ...Object.fromEntries(Object.entries(links).map(([link, target]) => [link, [text(target), unix(0o120755)]])),
      } as Zippable));
    } else {
      const source = path.join(f.root, "source");
      for (const [file, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
        await fs.writeFile(path.join(source, file), content, { mode: 0o755 });
      }
      for (const [link, target] of Object.entries(links)) {
        await fs.mkdir(path.dirname(path.join(source, link)), { recursive: true });
        await fs.symlink(target, path.join(source, link));
      }
      archive = path.join(f.root, `chromium-v${V1}-pro.tar.gz`);
      await tar.create({ file: archive, cwd: source, gzip: true, preservePaths: true }, ["notes.txt", "core"]);
    }

    await assert.rejects(f.service.installImportZip(archive, { targetChannel: "official" }), { status: 400, message: /unsafe path/ });

    assert.equal(await fs.readFile(path.join(f.directoryOf(V1), executable), "utf8"), `fixture ${V1}`);
    assert.deepEqual((await fs.readdir(f.cache)).filter((entry) => entry.startsWith("import-staging-")), []);
  });
  assert.deepEqual(await fs.readdir(outside), []);
});

test("nothing is written through a link the archive itself carries", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await assert.rejects(f.importArchive({
    "core/dir": [text(outside), unix(0o120755)],
    "core/dir/file": [text("escaped"), unix(0o100644)],
    "core/dir/link": [text("target"), unix(0o120755)],
    [`core/${executable}`]: [text("fixture"), unix(0o100755)],
  }), { status: 400, message: /unsafe path/ });
  assert.deepEqual(await fs.readdir(outside), []);
});

test("publishing a core retries a rename an antivirus scanner briefly denies", async (t) => {
  const f = await fixture(t);
  await f.importVersion(V1);
  const rename = fs.rename;
  const denied = new Map<string, number>();
  // Only Windows retries. The retry is the first thing to ask for the platform after a denial, and
  // everything else keeps seeing the real one.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let justDenied = false;
  Object.defineProperty(process, "platform", { configurable: true, enumerable: true, get: () => {
    const answer = justDenied ? "win32" : platform.value;
    justDenied = false;
    return answer;
  } });
  t.after(() => Object.defineProperty(process, "platform", platform));
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    const attempts = denied.get(from) ?? 0;
    denied.set(from, attempts + 1);
    if (attempts === 0 && (from.includes("staging-") || to.includes("replacing-") || from.includes("replacing-"))) {
      justDenied = true;
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  await f.importArchive({ "README.txt": text("notes"), [`core/${executable}`]: text("reimported") });
  assert.equal(await fs.readFile(path.join(f.directoryOf(V1), executable), "utf8"), "reimported");
  await f.service.installPrivateRelease();
  await f.service.installPrivateRelease();
  assert.equal((await f.service.readPublicInfo()).core.channels.private.version, V1);
  assert.ok([...denied.values()].filter((attempts) => attempts > 1).length >= 4, "both publications and both move-asides were retried");
});

test("an interrupted private install is swept by the next one once stale, and by a clear at once", async (t) => {
  const f = await fixture(t);
  const plant = async (age: number) => {
    const staging = path.join(f.privateRoot, "private-staging-AbC123");
    const download = path.join(f.privateRoot, `cloakbrowser-${f.platform}.zip.4242.1700000000000.download`);
    await fs.mkdir(path.join(staging, "tree"), { recursive: true });
    await fs.writeFile(download, "partial");
    const at = new Date(Date.now() - age);
    for (const leftover of [staging, download]) await fs.utimes(leftover, at, at);
  };
  const leftovers = async () => (await fs.readdir(f.privateRoot)).filter((name) => name.startsWith("private-staging-") || name.endsWith(".download"));

  await plant(60_000);
  await f.service.installPrivateRelease();
  assert.equal((await leftovers()).length, 2, "a recent one may belong to another process");
  await plant(48 * 60 * 60 * 1000);
  await f.service.installPrivateRelease();
  assert.deepEqual(await leftovers(), []);
  await plant(60_000);
  await f.service.clearCache({ targetChannel: "private" });
  assert.deepEqual(await leftovers(), []);
  assert.equal((await f.service.readPublicInfo()).core.channels.private.installed, true);
});

test("an official install follows the current GitHub mirror setting, not the last launch's", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  t.after(() => { restoreGithubMirrorFetch(); globalThis.fetch = originalFetch; });
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => { requests.push(String(input)); return new Response("ok"); }) as typeof fetch;
  const manifest = `https://cloakbrowser.dev/releases/pro/chromium-v${V2}/SHA256SUMS`;
  f.state.onDownload = async () => { await fetch(manifest); };
  applyGithubMirrorFetch(normalizeSettings({ networkTrace: { githubMirrorProviderId: "custom", customGithubMirrorPrefix: "https://dead.example/" } }));

  f.patch({ networkTrace: { githubMirrorProviderId: "off" } });
  await f.service.install();
  assert.deepEqual(requests, [manifest]);

  requests.length = 0;
  await fs.rm(f.cache, { recursive: true, force: true });
  f.patch({ networkTrace: { githubMirrorProviderId: "auto-best" } });
  f.state.mirrorPrefix = "https://best.example/";
  await f.service.install();
  assert.deepEqual(requests, [`https://best.example/https://github.com/CloakHQ/cloakbrowser/releases/download/chromium-v${V2}-pro/SHA256SUMS`]);
});

test("a five-part revision is filed under its own version over a four-part build of the same Chromium", async (t) => {
  const f = await fixture(t);
  await f.importVersion("156.0.8078.47");
  const { analysis, info } = await f.importVersion(V2);
  assert.equal(analysis.importedVersion, V2);
  assert.equal(analysis.operation, "upgrade");
  assert.equal(info.version, V2);
  assert.deepEqual(await f.builds(), [`chromium-${V2}-pro`]);
});
