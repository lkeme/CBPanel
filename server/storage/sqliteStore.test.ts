import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defaultProfile } from "../../src/shared/profile";
import { SqlitePanelRepository } from "./sqliteStore";

const STORE_ID = "dhdgffkkebhmkfjojejmpbldmpobfkfo";

test("concurrent core and background settings patches preserve every group and binary sibling", async () => {
  for (const initializeFirst of [false, true]) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-settings-concurrent-"));
    const repository = new SqlitePanelRepository({ dataDir: directory });
    try {
      if (initializeFirst) await repository.initialize();
      await Promise.all([
        repository.saveSettings({ binary: { privateRepositoryUrl: "https://github.com/fixture/private-core" } }),
        repository.saveSettings({ xray: { checkForUpdatesOnStartup: true } }),
        repository.saveSettings({ binary: { privateChannelUnlocked: true } }),
      ]);
      const saved = await repository.getSettings();
      assert.equal(saved.binary.privateRepositoryUrl, "https://github.com/fixture/private-core");
      assert.equal(saved.binary.privateChannelUnlocked, true);
      assert.equal(saved.xray.checkForUpdatesOnStartup, true);
    } finally {
      repository.close();
      const resolved = path.resolve(directory);
      assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
      assert.ok(path.basename(resolved).startsWith("cbpanel-settings-concurrent-"));
      await fs.rm(resolved, { recursive: true, force: true });
    }
  }
});

test("empty SQLite store starts without profiles and writes default settings", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profiles = await repository.listProfiles();
  const settings = await repository.getSettings();
  const info = await repository.getInfo();

  assert.equal(profiles.length, 0);
  assert.equal(settings.desktop.closeBehavior, "ask");
  assert.equal(info.kind, "sqlite");

  repository.close();
});

test("a snapshot puts back every row as it was, whatever the rows hold", async () => {
  const directory = await makeTempDir();
  const databasePath = path.join(directory, "cbpanel.sqlite");
  const snapshotPath = path.join(directory, "snapshot.sqlite");
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Snapshot", tags: ["one"] });
  const raw = new DatabaseSync(databasePath);
  try {
    // A row the backup decoder would refuse, and a reference that is already broken.
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.prepare("UPDATE groups SET name = ' '").run();
    raw.prepare("INSERT INTO environment_extensions VALUES (?, 'gone', 'revision')").run(profile.id);
    const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name));
    const dump = () => tables.map((name) => raw.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all());
    const before = dump();
    await repository.writeSnapshot(snapshotPath);

    await repository.createGroup({ name: "Later" });
    await repository.saveSettings({ binary: { privateChannelUnlocked: true } });
    await repository.softDeleteEnvironment(profile.id);
    assert.notDeepEqual(dump(), before);
    // As a newer version would find it.
    raw.exec("ALTER TABLE tags ADD COLUMN added_later TEXT");
    await repository.restoreSnapshot(snapshotPath);
    raw.exec("ALTER TABLE tags DROP COLUMN added_later");
    assert.deepEqual(dump(), before);

    // Constraints are enforced again, and a missing snapshot changes nothing.
    await assert.rejects(repository.restoreSnapshot(path.join(directory, "missing.sqlite")), { code: "ENOENT" });
    assert.deepEqual(dump(), before);
    assert.ok(await repository.createGroup({ name: "Still writable" }));
  } finally {
    raw.close();
    repository.close();
  }
});

test("a restore step that fills the disk reports that, gives the space back, and leaves the store usable", async () => {
  const directory = await makeTempDir();
  const databasePath = path.join(directory, "cbpanel.sqlite");
  const snapshotPath = path.join(directory, "snapshot.sqlite");
  const source = new SqlitePanelRepository({ dataDir: await makeTempDir() });
  for (let index = 0; index < 20; index += 1) await source.createGroup({ name: `Group ${index}`, description: "x".repeat(100_000) });
  await source.writeSnapshot(snapshotPath);
  const data = await source.exportFullBackupData();
  source.close();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const steps = [() => repository.restoreFullBackupData(data), () => repository.restoreSnapshot(snapshotPath)];
  // The limits make SQLite fail like a full disk does, after it has moved rows from memory to the WAL file.
  const limitSpace = () => (repository as unknown as { db: DatabaseSync }).db
    .exec("PRAGMA max_page_count = 200; PRAGMA cache_size = 10; PRAGMA cache_spill = 10");

  for (const [index, step] of steps.entries()) {
    await repository.createGroup({ name: `Kept ${index}` });
    const before = await repository.exportFullBackupData();
    limitSpace();
    await assert.rejects(step(), /database or disk is full/);
    await assert.rejects(fs.access(`${databasePath}-wal`), { code: "ENOENT" });
    assert.deepEqual(await repository.exportFullBackupData(), before);
  }

  // On a disk that is really full, closing can only remove the WAL file if no earlier rows wait in it. A second
  // connection keeps closing from moving them, so the database file shows what was in it before the step.
  const other = new DatabaseSync(databasePath);
  other.prepare("SELECT COUNT(*) FROM groups").get();
  for (const [index, step] of steps.entries()) {
    const name = `Waiting ${index}`;
    await repository.createGroup({ name });
    limitSpace();
    await assert.rejects(step(), /database or disk is full/);
    const copyPath = path.join(directory, `copy-${index}.sqlite`);
    await fs.copyFile(databasePath, copyPath);
    const copy = new DatabaseSync(copyPath);
    assert.ok(copy.prepare("SELECT 1 FROM groups WHERE name = ?").get(name), name);
    copy.close();
  }

  // SQLite ends a transaction by itself when a plain statement fills the disk.
  const group = await repository.createGroup({ name: "Grows" });
  limitSpace();
  await assert.rejects(repository.updateGroup(group.id, { description: "x".repeat(2_000_000) }), /database or disk is full/);

  // Reopening can fail as well, and must be tried again once the cause is gone.
  const before = await repository.exportFullBackupData();
  other.exec("BEGIN IMMEDIATE");
  await assert.rejects(repository.restoreSnapshot(snapshotPath), /database is locked/);
  await assert.rejects(repository.listGroups(), /database is locked/);
  other.close();
  assert.deepEqual(await repository.exportFullBackupData(), before);
  repository.close();
});

test("taking the snapshot for a restore moves waiting rows into the database file first", async () => {
  const directory = await makeTempDir();
  const databasePath = path.join(directory, "cbpanel.sqlite");
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.createGroup({ name: "Waiting" });
  assert.ok((await fs.stat(`${databasePath}-wal`)).size > 0);
  await repository.writeSnapshot(path.join(directory, "snapshot.sqlite"));
  // Otherwise the restore steps would have to move them, at a point where a full disk owes a recovery.
  assert.equal((await fs.stat(`${databasePath}-wal`)).size, 0);
  repository.close();
});

test("profile CRUD, duplicate, import, and export round-trip through normalization", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const created = await repository.createProfile({ name: "  Created  ", tags: [" a ", ""] });
  const updated = await repository.updateProfile(created.id, { group: "  QA  " });
  const duplicated = await repository.duplicateProfile(created.id);
  const imported = await repository.importProfiles([{ name: "Imported", id: created.id }]);
  const exported = await repository.exportProfiles();

  assert.equal(created.name, "Created");
  assert.deepEqual(created.tags, ["a"]);
  assert.equal(updated.group, "QA");
  assert.notEqual(duplicated.id, created.id);
  assert.equal(imported.imported, 1);
  assert.equal(new Set(exported.profiles.map((profile) => profile.id)).size, exported.profiles.length);

  await repository.deleteProfile(created.id);
  assert.equal(await repository.getProfile(created.id), undefined);

  repository.close();
});

test("profile names stay unique across create, update, and import, and copies take a numbered suffix", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const first = await repository.createProfile({ name: "Unique Name" });
  await assert.rejects(
    () => repository.createProfile({ name: " unique name " }),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE",
  );

  await repository.updateProfile(first.id, { notes: "same profile keeps its own name" });
  await assert.rejects(
    () => repository.importProfiles([{ name: "UNIQUE NAME" }]),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE",
  );

  const second = await repository.createProfile({ name: "Second Name" });
  await assert.rejects(
    () => repository.updateProfile(second.id, { name: " unique name " }),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE",
  );

  const copyOne = await repository.duplicateProfile(first.id);
  const copyTwo = await repository.duplicateProfile(first.id);
  assert.equal(copyOne.name, "Unique Name 副本");
  assert.equal(copyTwo.name, "Unique Name 副本 2");

  repository.close();
});

test("a name held by a trashed environment is refused with its own code, not the plain duplicate one", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const trashed = await repository.createProfile({ name: "Trashed Name" });
  const survivor = await repository.createProfile({ name: "Survivor" });
  await repository.deleteProfile(trashed.id);

  // The occupier is invisible to listProfiles, so the code has to say where it is or the panel cannot
  // tell the user what to do about it.
  await assert.rejects(
    () => repository.createProfile({ name: " trashed name " }),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE_IN_TRASH",
  );
  await assert.rejects(
    () => repository.updateProfile(survivor.id, { name: "TRASHED NAME" }),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE_IN_TRASH",
  );
  await assert.rejects(
    () => repository.importProfiles([{ name: "Trashed Name" }]),
    (error: unknown) => (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE_IN_TRASH",
  );

  // An active occupier keeps the plain code, so the two cases stay distinguishable.
  await assert.rejects(
    () => repository.createProfile({ name: "Survivor" }),
    (error: unknown) => (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE",
  );

  // Emptying the trash is the escape the message promises.
  await repository.clearTrashEnvironments();
  const reused = await repository.createProfile({ name: "Trashed Name" });
  assert.equal(reused.name, "Trashed Name");

  repository.close();
});

// Two rows holding one normalized name is unreachable through the checked API — the check itself refuses the
// second — so the fixture goes in the one way that writes rows verbatim: restoreFullBackupData, which is what
// a hand-edited .cbpb reaches. With both an active and a trashed holder present, an unordered `LIMIT 1` picked
// whichever the scan reached first, so the user was told to go and empty the trash over a name they can see
// occupied in the list. The active occupier is the actionable answer and wins.
test("with an active and a trashed holder of one name, the active occupier is the one reported", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const active = await repository.createProfile({ name: "Shared Name" });
  const trashed = await repository.createProfile({ name: "Placeholder" });
  await repository.deleteProfile(trashed.id);
  const backup = await repository.exportFullBackupData();
  await repository.restoreFullBackupData({
    ...backup,
    profiles: backup.profiles.map((profile) => (profile.id === trashed.id ? { ...profile, name: "Shared Name" } : profile)),
    environments: backup.environments.map((environment) => (environment.id === trashed.id
      ? { ...environment, name: "Shared Name", runtimeProfile: { ...environment.runtimeProfile, name: "Shared Name" } }
      : environment)),
  });

  // The state the ordering is about: the same name held twice, once in the list and once in the trash.
  assert.deepEqual((await repository.listProfiles()).map((profile) => profile.name), ["Shared Name"]);
  assert.deepEqual((await repository.listTrashEnvironments()).map((item) => item.environment.name), ["Shared Name"]);
  await assert.rejects(
    () => repository.createProfile({ name: " shared name " }),
    (error: unknown) => (error as { status?: number; code?: string }).status === 409
      && (error as { status?: number; code?: string }).code === "PROFILE_NAME_DUPLICATE",
  );
  // And renaming the one visible holder out of the way leaves only the trashed one, which then answers.
  await repository.updateProfile(active.id, { name: "Renamed" });
  await assert.rejects(
    () => repository.createProfile({ name: "Shared Name" }),
    (error: unknown) => (error as { code?: string }).code === "PROFILE_NAME_DUPLICATE_IN_TRASH",
  );

  repository.close();
});

test("profile facade projects groups, tags, and active environments", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const created = await repository.createProfile({
    name: "Registry Profile",
    group: "Research",
    tags: ["alpha", "beta"],
  });
  const [environment] = await repository.listEnvironments();
  const groups = await repository.listGroups();
  const tags = await repository.listTags();

  assert.equal(environment.id, created.id);
  assert.equal(environment.name, "Registry Profile");
  assert.equal(groups.some((group) => group.name === "Research"), true);
  assert.equal(tags.some((tag) => tag.name === "alpha"), true);
  assert.equal(tags.some((tag) => tag.name === "beta"), true);
  assert.equal(environment.tagIds.length, 2);

  repository.close();
});

test("profile delete soft-deletes environment while preserving trash restore", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const created = await repository.createProfile({ name: "Trash Me" });
  await repository.deleteProfile(created.id);

  assert.equal(await repository.getProfile(created.id), undefined);
  assert.equal((await repository.listProfiles()).length, 0);

  const trash = await repository.listTrashEnvironments();
  assert.equal(trash.length, 1);
  assert.equal(trash[0].environment.id, created.id);

  const restored = await repository.restoreEnvironment(created.id);
  assert.equal(restored.id, created.id);
  assert.equal((await repository.listProfiles()).length, 1);
  assert.equal((await repository.listTrashEnvironments()).length, 0);

  await repository.deleteProfile(created.id);
  await repository.permanentlyDeleteEnvironment(created.id);
  assert.equal((await repository.listTrashEnvironments()).length, 0);

  repository.close();
});

test("environment facade supports CRUD, duplicate, soft delete, and trash clearing", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const created = await repository.createEnvironment({ name: "Environment A", group: "Ops" });
  const updated = await repository.updateEnvironment(created.id, { name: "Environment B", tags: ["live"] });
  const duplicated = await repository.duplicateEnvironment(created.id);

  assert.equal(created.name, "Environment A");
  assert.equal(updated.name, "Environment B");
  assert.deepEqual(updated.runtimeProfile.tags, ["live"]);
  assert.notEqual(duplicated.id, created.id);
  assert.equal((await repository.listEnvironments()).length, 2);

  await repository.softDeleteEnvironment(created.id, "test-clear");
  assert.equal(await repository.getProfile(created.id), undefined);
  assert.equal((await repository.listTrashEnvironments()).length, 1);

  const cleared = await repository.clearTrashEnvironments();
  assert.equal(cleared.deleted, 1);
  assert.equal((await repository.listTrashEnvironments()).length, 0);
  assert.equal(await repository.getEnvironment(created.id), undefined);
  assert.equal((await repository.listEnvironments()).length, 1);

  repository.close();
});

test("proxy registry masks secrets by default and keeps full secrets for internal reads", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  await repository.createProxy({
    name: "Proxy Profile",
    scheme: "http",
    host: "example.test",
    port: "8080",
    username: "alice",
    password: "secret",
  });

  const masked = await repository.listProxies();
  const full = await repository.listProxies({ includeSecrets: true });

  assert.equal(masked.length, 1);
  assert.equal(masked[0].host, "example.test");
  assert.equal(masked[0].username, "alice");
  assert.equal(masked[0].password, "");
  assert.equal(full[0].password, "secret");

  repository.close();
});

test("environment network checks persist across profile facade updates", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({ name: "Network Check" });
  const checked = await repository.saveEnvironmentNetworkCheck(profile.id, {
    checkedAt: "2026-06-03T00:00:00.000Z",
    ok: true,
    ip: "203.0.113.10",
    latencyMs: 123,
    geo: {
      countryCode: "JP",
      timezone: "Asia/Tokyo",
      locale: "ja-JP",
    },
    source: "environment-check",
  });

  assert.equal(checked.lastNetworkCheck?.ok, true);
  assert.equal(checked.lastNetworkCheck?.ip, "203.0.113.10");
  assert.equal(checked.lastNetworkCheck?.geo?.timezone, "Asia/Tokyo");

  await repository.updateProfile(profile.id, { notes: "keep the check" });
  const updated = await repository.getEnvironment(profile.id);

  assert.equal(updated?.lastNetworkCheck?.ip, "203.0.113.10");
  assert.equal(updated?.lastNetworkCheck?.geo?.locale, "ja-JP");

  repository.close();
});

test("proxy registry rejects unsupported proxy schemes", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  await assert.rejects(
    repository.createProxy({
      name: "Unsupported Proxy",
      scheme: "socks5h" as never,
      host: "proxy.example.test",
      port: "1080",
    }),
    (error) => {
      assert.equal((error as { status?: number }).status, 400);
      return true;
    },
  );

  repository.close();
});

test("registry create methods ignore blank ids instead of overwriting existing rows", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const firstProfile = await repository.createProfile({ id: "", name: "Profile A" });
  const secondProfile = await repository.createProfile({ id: "", name: "Profile B" });
  const profiles = await repository.listProfiles();
  assert.notEqual(firstProfile.id, "");
  assert.notEqual(secondProfile.id, "");
  assert.notEqual(firstProfile.id, secondProfile.id);
  assert.equal(profiles.some((profile) => profile.name === "Profile A"), true);
  assert.equal(profiles.some((profile) => profile.name === "Profile B"), true);

  const firstGroup = await repository.createGroup({ id: "", name: "Group A" });
  const secondGroup = await repository.createGroup({ id: "", name: "Group B" });
  const groups = await repository.listGroups();
  assert.notEqual(firstGroup.id, "");
  assert.notEqual(secondGroup.id, "");
  assert.notEqual(firstGroup.id, secondGroup.id);
  assert.equal(groups.some((group) => group.name === "Group A"), true);
  assert.equal(groups.some((group) => group.name === "Group B"), true);

  const firstTag = await repository.createTag({ id: "   ", name: "Tag A" });
  const secondTag = await repository.createTag({ id: "   ", name: "Tag B" });
  const tags = await repository.listTags();
  assert.notEqual(firstTag.id, secondTag.id);
  assert.equal(tags.some((tag) => tag.name === "Tag A"), true);
  assert.equal(tags.some((tag) => tag.name === "Tag B"), true);

  const firstProxy = await repository.createProxy({
    id: "",
    name: "Proxy A",
    scheme: "http",
    host: "proxy-a.example.test",
    port: "8080",
  });
  const secondProxy = await repository.createProxy({
    id: "",
    name: "Proxy B",
    scheme: "http",
    host: "proxy-b.example.test",
    port: "8081",
  });
  const proxies = await repository.listProxies({ includeSecrets: true });
  assert.notEqual(firstProxy.id, secondProxy.id);
  assert.equal(proxies.some((proxy) => proxy.name === "Proxy A"), true);
  assert.equal(proxies.some((proxy) => proxy.name === "Proxy B"), true);

  const firstExtension = await repository.createExtension({
    id: "",
    name: "Extension A",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension-a"),
  });
  const secondExtension = await repository.createExtension({
    id: "",
    name: "Extension B",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension-b"),
  });
  const extensions = await repository.listExtensions();
  assert.notEqual(firstExtension.id, secondExtension.id);
  assert.equal(extensions.some((extension) => extension.name === "Extension A"), true);
  assert.equal(extensions.some((extension) => extension.name === "Extension B"), true);

  repository.close();
});

test("registry create methods reject duplicate ids instead of upserting existing rows", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({ id: "profile-duplicate", name: "Profile A" });
  await assertDuplicateId(repository.createProfile({ id: profile.id, name: "Profile B" }));
  assert.equal((await repository.getProfile(profile.id))?.name, "Profile A");

  const group = await repository.createGroup({ id: "group-duplicate", name: "Group A" });
  await assertDuplicateId(repository.createGroup({ id: group.id, name: "Group B" }));
  assert.equal((await repository.listGroups()).find((item) => item.id === group.id)?.name, "Group A");

  const tag = await repository.createTag({ id: "tag-duplicate", name: "Tag A" });
  await assertDuplicateId(repository.createTag({ id: tag.id, name: "Tag B" }));
  assert.equal((await repository.listTags()).find((item) => item.id === tag.id)?.name, "Tag A");

  const proxy = await repository.createProxy({
    id: "proxy-duplicate",
    name: "Proxy A",
    scheme: "http",
    host: "proxy-a.example.test",
    port: "8080",
  });
  await assertDuplicateId(
    repository.createProxy({
      id: proxy.id,
      name: "Proxy B",
      scheme: "http",
      host: "proxy-b.example.test",
      port: "8081",
    }),
  );
  assert.equal((await repository.listProxies({ includeSecrets: true })).find((item) => item.id === proxy.id)?.name, "Proxy A");

  const extension = await repository.createExtension({
    id: "extension-duplicate",
    name: "Extension A",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension-a"),
  });
  await assertDuplicateId(
    repository.createExtension({
      id: extension.id,
      name: "Extension B",
      sourceKind: "local-directory",
      sourceUrl: path.join(directory, "extension-b"),
    }),
  );
  assert.equal((await repository.listExtensions()).find((item) => item.id === extension.id)?.name, "Extension A");

  repository.close();
});

test("referenced group and proxy deletes return reference conflicts", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({
    group: "Referenced",
  });
  const proxy = await repository.createProxy({
    name: "Referenced Proxy",
    scheme: "http",
    host: "proxy.example.test",
    port: "8080",
  });
  await repository.updateEnvironment(profile.id, { proxyId: proxy.id });
  const group = (await repository.listGroups()).find((item) => item.name === "Referenced");

  assert.ok(group);
  await assert.rejects(repository.deleteGroup(group.id), (error) => {
    assert.equal((error as { status?: number }).status, 409);
    assert.equal((error as { code?: string }).code, "REFERENCE_CONFLICT");
    assert.deepEqual((error as { usage?: { environmentIds: string[] } }).usage?.environmentIds, [profile.id]);
    return true;
  });
  await assert.rejects(repository.deleteProxy(proxy.id), (error) => {
    assert.equal((error as { status?: number }).status, 409);
    assert.equal((error as { code?: string }).code, "REFERENCE_CONFLICT");
    return true;
  });

  repository.close();
});

test("environment local proxies do not create proxy registry records", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({
    proxy: {
      ...defaultProfile().proxy,
      enabled: true,
      host: "local.example.test",
      port: "8080",
    },
  });

  const proxies = await repository.listProxies({ includeSecrets: true });
  const environment = await repository.getEnvironment(profile.id);
  const projected = await repository.getProfile(profile.id);

  assert.equal(proxies.some((proxy) => proxy.host === "local.example.test"), false);
  assert.equal(environment?.proxyId, undefined);
  assert.equal(projected?.proxy.host, "local.example.test");

  repository.close();
});

test("explicit proxy registry binding projects into the profile facade", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({ name: "Managed Proxy Environment" });
  const proxy = await repository.createProxy({
    name: "Managed Proxy",
    scheme: "http",
    host: "managed.example.test",
    port: "8081",
    username: "operator",
    password: "secret",
  });

  const environment = await repository.updateEnvironment(profile.id, { proxyId: proxy.id });
  const projected = await repository.getProfile(profile.id);

  assert.equal(environment.proxyId, proxy.id);
  assert.equal(projected?.proxy.enabled, true);
  assert.equal(projected?.proxy.host, "managed.example.test");
  assert.equal(projected?.proxy.username, "operator");

  repository.close();
});

test("group and tag merges refresh profile facade projection", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({
    group: "Old Group",
    tags: ["old-tag"],
  });
  const targetGroup = await repository.createGroup({ name: "New Group" });
  const sourceGroup = (await repository.listGroups()).find((item) => item.name === "Old Group");
  const targetTag = await repository.createTag({ name: "new-tag" });
  const sourceTag = (await repository.listTags()).find((item) => item.name === "old-tag");

  assert.ok(sourceGroup);
  assert.ok(sourceTag);
  await repository.mergeGroup(sourceGroup.id, targetGroup.id);
  await repository.mergeTag(sourceTag.id, targetTag.id);

  const updated = await repository.getProfile(profile.id);
  assert.equal(updated?.group, "New Group");
  assert.deepEqual(updated?.tags, ["new-tag"]);

  repository.close();
});

test("proxy replacement refreshes profile facade and removes proxy when unbound", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({ name: "Replace Proxy" });
  const oldProxy = await repository.createProxy({
    name: "Old Proxy",
    scheme: "http",
    host: "old.example.test",
    port: "8080",
  });
  const newProxy = await repository.createProxy({
    name: "New Proxy",
    scheme: "http",
    host: "new.example.test",
    port: "8081",
  });

  await repository.updateEnvironment(profile.id, { proxyId: oldProxy.id });
  await repository.replaceProxyReferences(oldProxy.id, newProxy.id);
  assert.equal((await repository.getProfile(profile.id))?.proxy.host, "new.example.test");

  // Unbinding alone is no choice of a direct connection: the environment refuses to launch.
  await repository.replaceProxyReferences(newProxy.id);
  assert.equal((await repository.getProfile(profile.id))?.proxy.enabled, true);
  assert.equal((await repository.getProfile(profile.id))?.proxy.removed?.proxyName, "New Proxy");

  await repository.updateEnvironment(profile.id, { proxyId: newProxy.id });
  await repository.replaceProxyReferences(newProxy.id, undefined, { direct: true });
  const unboundEnvironment = await repository.getEnvironment(profile.id);
  const unboundProfile = await repository.getProfile(profile.id);
  assert.equal(unboundEnvironment?.proxyId, undefined);
  assert.equal(unboundEnvironment?.runtimeProfile.proxy.enabled, false);
  assert.equal(unboundEnvironment?.runtimeProfile.proxy.host, "");
  assert.equal(unboundProfile?.proxy.enabled, false);
  assert.equal(unboundProfile?.proxy.host, "");

  repository.close();
});

test("extension registry protects referenced deletes and projects installed paths", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });

  const profile = await repository.createProfile({ name: "Extension Profile" });
  const extension = await repository.createExtension({
    name: "Local Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    version: "1.0.0",
    manifestVersion: 3,
    permissions: ["storage"],
    installState: "installed",
    localPath: path.join(directory, "extension"),
  });

  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);

  await assert.rejects(repository.deleteExtension(extension.id), (error) => {
    assert.equal((error as { status?: number }).status, 409);
    assert.equal((error as { code?: string }).code, "REFERENCE_CONFLICT");
    assert.deepEqual((error as { usage?: { environmentIds: string[] } }).usage?.environmentIds, [profile.id]);
    return true;
  });

  // The row projection carries the binding, not a directory: extension paths are resolved at launch.
  const projected = await repository.getProfile(profile.id);
  assert.deepEqual(projected?.runtime.extensionPaths, []);
  assert.deepEqual((await repository.getEnvironment(profile.id))?.extensionIds, [extension.id]);

  await repository.unbindExtensionFromEnvironments(extension.id);
  await repository.deleteExtension(extension.id);
  assert.equal((await repository.listExtensions()).length, 0);

  repository.close();
});

test("extension bindings keep stable lifecycle revisions until an actual unbind and rebind", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Lifecycle Binding" });
  const extension = await repository.createExtension({
    name: "Lifecycle Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
  });

  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  const first = (await repository.listEnvironmentExtensionBindings(profile.id))[0];
  assert.ok(first?.lifecycleRevision);
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  assert.equal((await repository.listEnvironmentExtensionBindings(profile.id))[0]?.lifecycleRevision, first.lifecycleRevision);

  await repository.unbindExtensionFromEnvironments(extension.id, [profile.id]);
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  const rebound = (await repository.listEnvironmentExtensionBindings(profile.id))[0];
  assert.ok(rebound?.lifecycleRevision);
  assert.notEqual(rebound.lifecycleRevision, first.lifecycleRevision);
  repository.close();
});

test("extension acquisition settings persist across SQLite reopen", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.saveSettings({
    extensionAcquisition: {
      artifactProviderId: "chrome-web-store",
      crxsosoDisclosureVersionAccepted: 1,
    },
  });
  repository.close();

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  assert.deepEqual((await reopened.getSettings()).extensionAcquisition, {
    artifactProviderId: "chrome-web-store",
    crxsosoDisclosureVersionAccepted: 1,
  });
  reopened.close();
});

test("a v1.0.24 settings row and backup migrate once, and later choices of the same values stay", async () => {
  const directory = await makeTempDir();
  const first = new SqlitePanelRepository({ dataDir: directory });
  const { schemaVersion: _version, ...legacy } = await first.getSettings();
  first.close();
  legacy.appearance = { ...legacy.appearance, baseFontSize: 14, theme: "dark" };
  const databasePath = path.join(directory, "cbpanel.sqlite");
  const db = new DatabaseSync(databasePath);
  db.prepare("UPDATE app_settings SET settings_json = ?").run(JSON.stringify(legacy));
  db.close();

  const repository = new SqlitePanelRepository({ dataDir: directory });
  assert.equal((await repository.getSettings()).appearance.baseFontSize, 16);
  assert.equal((await repository.getSettings()).appearance.theme, "dark");
  await repository.saveSettings({ appearance: { baseFontSize: 14 } });
  assert.equal((await repository.getSettings()).appearance.baseFontSize, 14);

  const backup = await repository.exportFullBackupData();
  await repository.saveSettings({ appearance: { baseFontSize: 20 } });
  await repository.restoreFullBackupData(backup);
  assert.equal((await repository.getSettings()).appearance.baseFontSize, 14);
  await repository.restoreFullBackupData({ ...backup, settings: legacy as typeof backup.settings });
  assert.equal((await repository.getSettings()).appearance.baseFontSize, 16);
  repository.close();
});

test("explicit extension unbind validates every environment before deleting any binding", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Atomic Unbind" });
  const extension = await repository.createExtension({
    name: "Atomic Unbind Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
  });
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);

  await assert.rejects(
    repository.unbindExtensionFromEnvironments(extension.id, [profile.id, "missing-environment"]),
    (error) => (error as { status?: number }).status === 404,
  );

  assert.deepEqual(
    (await repository.listEnvironmentExtensionBindings(profile.id)).map((binding) => binding.extensionId),
    [extension.id],
  );
  repository.close();
});

test("environment package binding metadata must name an actual mapped binding even without a revision", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const environment = await repository.createEnvironment({ name: "Unbound Package Pair" });
  const extension = await repository.createExtension({
    name: "Unbound Package Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
  });
  const groups = await repository.listGroups();
  const beforeEnvironmentIds = (await repository.listEnvironments()).map((item) => item.id);
  const beforeExtensionIds = (await repository.listExtensions()).map((item) => item.id);

  await assert.rejects(repository.importEnvironmentPackage({
    environments: [environment],
    groups,
    extensions: [extension],
    environmentExtensionBindings: [{
      environmentId: environment.id,
      extensionId: extension.id,
      lifecycleRevision: "binding-test",
    }],
  }), /unbound entity pair/);

  assert.deepEqual((await repository.listEnvironments()).map((item) => item.id), beforeEnvironmentIds);
  assert.deepEqual((await repository.listExtensions()).map((item) => item.id), beforeExtensionIds);
  repository.close();
});

test("full backup restore rejects unknown binding metadata even when its revision is omitted", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Binding Metadata Validation" });
  const extension = await repository.createExtension({
    name: "Binding Metadata Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
  });
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  const backup = await repository.exportFullBackupData();
  backup.environmentExtensionBindings = [{
    environmentId: "missing-environment",
    extensionId: extension.id,
    lifecycleRevision: "binding-test",
  }];

  await assert.rejects(repository.restoreFullBackupData(backup), /binding metadata references an unknown entity/);
  assert.ok(await repository.getEnvironment(profile.id));
  assert.ok(await repository.getExtension(extension.id));
  repository.close();
});

test("trashed environments neither block extension deletes nor survive as bindings", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Trashed Extension Profile" });
  const extension = await repository.createExtension({
    name: "Orphan Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
    localPath: path.join(directory, "extension"),
  });
  await repository.bindExtensionToEnvironments(extension.id, [profile.id]);
  await repository.deleteProfile(profile.id);

  await repository.deleteExtension(extension.id);
  assert.equal((await repository.listExtensions()).length, 0);

  const restored = await repository.restoreEnvironment(profile.id);
  assert.deepEqual(restored.extensionIds, []);
  assert.deepEqual((await repository.getEnvironment(profile.id))?.extensionIds, []);

  repository.close();
});

test("binding an extension to a trashed environment is a 404", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Soon Trashed" });
  const extension = await repository.createExtension({
    name: "Bindable Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "extension"),
    installState: "installed",
    localPath: path.join(directory, "extension"),
  });
  await repository.deleteProfile(profile.id);

  await assert.rejects(repository.bindExtensionToEnvironments(extension.id, [profile.id]), (error) => {
    assert.equal((error as { status?: number }).status, 404);
    return true;
  });
  const restored = await repository.restoreEnvironment(profile.id);
  assert.deepEqual(restored.extensionIds, []);

  repository.close();
});

test("extension rows normalize directory mode per source kind and round-trip the manifest key", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const legacyDirectory = await repository.createExtension({
    name: "Legacy Directory Extension",
    sourceKind: "local-directory",
    sourceUrl: path.join(directory, "legacy"),
    localPath: path.join(directory, "legacy"),
    installState: "installed",
    manifestKey: "legacy-manifest-key",
  });
  const snapshot = await repository.createExtension({
    name: "Managed Snapshot Extension",
    sourceKind: "managed-snapshot",
    directoryMode: "copy",
    installState: "download-pending",
  });

  assert.equal(legacyDirectory.directoryMode, "reference");
  assert.equal(legacyDirectory.manifestKey, "legacy-manifest-key");
  assert.equal(snapshot.directoryMode, undefined);

  const flipped = await repository.updateExtension(legacyDirectory.id, { sourceKind: "local-zip" });
  assert.equal(flipped.directoryMode, undefined);
  assert.equal(flipped.manifestKey, "legacy-manifest-key");

  // insertExtensionExact writes directory_mode verbatim, so this restores a legacy NULL column.
  const exported = await repository.exportFullBackupData();
  await repository.restoreFullBackupData({
    ...exported,
    extensions: exported.extensions.map((item) => ({
      ...item,
      sourceKind: item.id === legacyDirectory.id ? ("local-directory" as const) : item.sourceKind,
      directoryMode: undefined,
    })),
  });
  const restored = await repository.listExtensions();
  const rereadDirectory = restored.find((item) => item.id === legacyDirectory.id);
  assert.equal(rereadDirectory?.directoryMode, "reference");
  assert.equal(rereadDirectory?.manifestKey, "legacy-manifest-key");
  assert.equal(restored.find((item) => item.id === snapshot.id)?.directoryMode, undefined);

  repository.close();
});

test("extension acquisition authority round-trips without changing legacy store projections", async () => {
  const directory = await makeTempDir();
  const artifactArchivePath = path.join(directory, "extension-artifacts", "extension-store", "current.crx");
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const created = await repository.createExtension({
    id: "extension-store",
    name: "Verified Store Extension",
    sourceKind: "local-crx",
    sourceUrl: artifactArchivePath,
    sha256: "a".repeat(64),
    manifestSha256: "c".repeat(64),
    storeIdentity: {
      namespace: "chrome-web-store",
      storeId: STORE_ID,
      listingUrl: `https://chromewebstore.google.com/detail/${STORE_ID}`,
    },
    provenance: {
      schemaVersion: 1,
      catalog: { providerId: "crxsoso", observedAt: "2026-08-26T00:00:00.000Z" },
      artifact: {
        providerId: "chrome-web-store",
        finalByteHost: "clients2.googleusercontent.com",
        fetchedAt: "2026-08-26T00:00:01.000Z",
        format: "crx3",
        size: 123,
        sha256: "a".repeat(64),
        retained: true,
      },
      verification: {
        level: "cws-publisher-verified",
        verifiedAt: "2026-08-26T00:00:02.000Z",
        proofDerivedStoreId: STORE_ID,
        developerKeySha256: "b".repeat(64),
        publisherKeySha256: "e".repeat(64),
        publisherTrustRootId: "chromium-cws",
        publisherTrustRootVersion: 1,
        manifestSha256: "c".repeat(64),
        treeSha256: "d".repeat(64),
      },
    },
    artifactArchivePath,
    updateProviderId: "chrome-web-store",
    updateState: {
      status: "available",
      checkedAt: "2026-08-26T01:00:00.000Z",
      availableVersion: "5.5.0",
    },
    installState: "installed",
  });
  assert.equal(created.storeId, STORE_ID);
  assert.equal(created.storeUrl, `https://chromewebstore.google.com/detail/${STORE_ID}`);
  repository.close();

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  const stored = await reopened.getExtension(created.id);
  assert.deepEqual(stored?.storeIdentity, created.storeIdentity);
  assert.deepEqual(stored?.provenance, created.provenance);
  assert.equal(stored?.artifactArchivePath, artifactArchivePath);
  assert.equal(stored?.updateProviderId, "chrome-web-store");
  assert.deepEqual(stored?.updateState, created.updateState);

  const internalSnapshot = await reopened.exportFullBackupData();
  await reopened.restoreFullBackupData(internalSnapshot);
  const exactRestored = await reopened.getExtension(created.id);
  assert.deepEqual(exactRestored?.storeIdentity, created.storeIdentity);
  assert.deepEqual(exactRestored?.provenance, created.provenance);
  assert.equal(exactRestored?.artifactArchivePath, artifactArchivePath);
  assert.equal(exactRestored?.updateProviderId, "chrome-web-store");

  const legacy = await reopened.createExtension({
    name: "Legacy Metadata",
    sourceKind: "chrome-web-store",
    storeId: "abcdefghijklmnop",
    storeUrl: "https://legacy.example.test/detail/abcdefghijklmnop",
  });
  assert.equal(legacy.storeIdentity, undefined);
  assert.equal(legacy.storeId, "abcdefghijklmnop");
  reopened.close();
});

test("malformed or unknown persisted acquisition authority fails closed", async () => {
  const directory = await makeTempDir();
  const databasePath = path.join(directory, "cbpanel.sqlite");
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const created = await repository.createExtension({ name: "Damaged", sourceKind: "local-directory" });
  repository.close();

  const raw = new DatabaseSync(databasePath);
  raw.prepare("UPDATE extensions SET provenance_json = ? WHERE id = ?").run("{bad json", created.id);
  raw.close();
  const malformed = new SqlitePanelRepository({ dataDir: directory });
  await assert.rejects(malformed.getExtension(created.id), /Stored JSON is invalid/);
  malformed.close();

  const unknown = new DatabaseSync(databasePath);
  unknown.prepare("UPDATE extensions SET provenance_json = ? WHERE id = ?").run(JSON.stringify({
    schemaVersion: 1,
    artifact: { providerId: "unknown", format: "crx3", retained: false },
    verification: { level: "unknown" },
  }), created.id);
  unknown.close();
  const rejected = new SqlitePanelRepository({ dataDir: directory });
  await assert.rejects(rejected.getExtension(created.id), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "EXTENSION_ACQUISITION_CONTRACT_INVALID");
    return true;
  });
  rejected.close();
});

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-sqlite-"));
}

async function assertDuplicateId(operation: Promise<unknown>): Promise<void> {
  await assert.rejects(operation, (error) => {
    assert.equal((error as { status?: number }).status, 409);
    assert.equal((error as { code?: string }).code, "ENTITY_ID_DUPLICATE");
    return true;
  });
}
