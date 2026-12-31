import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { type BrowserProfile, buildProxyUrl, defaultProfile, maskProfileSecrets } from "../../src/shared/profile";
import { SqlitePanelRepository } from "./sqliteStore";

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-relations-"));
}

async function names(repository: SqlitePanelRepository) {
  return {
    groups: (await repository.listGroups()).map((group) => group.name).sort(),
    tags: (await repository.listTags()).map((tag) => tag.name).sort(),
  };
}

async function byName<T extends { id: string; name: string }>(items: Promise<T[]>, name: string): Promise<T> {
  const item = (await items).find((candidate) => candidate.name === name);
  assert.ok(item, name);
  return item;
}

test("a renamed group and tag stay renamed after an edit, a restore from the trash and a restart", async () => {
  const directory = await makeTempDir();
  let repository = new SqlitePanelRepository({ dataDir: directory });
  const live = await repository.createProfile({ name: "Live", group: "Old", tags: ["oldtag"] });
  const trashed = await repository.createProfile({ name: "Trashed", group: "Old", tags: ["oldtag"] });
  await repository.deleteProfile(trashed.id);

  await repository.updateGroup((await byName(repository.listGroups(), "Old")).id, { name: "New" });
  await repository.updateTag((await byName(repository.listTags(), "oldtag")).id, { name: "newtag" });
  assert.equal((await repository.getProfile(live.id))?.group, "New");
  assert.deepEqual((await repository.getProfile(live.id))?.tags, ["newtag"]);
  await repository.updateProfile(live.id, { notes: "edited" });
  await repository.restoreEnvironment(trashed.id);
  repository.close();

  repository = new SqlitePanelRepository({ dataDir: directory });
  assert.deepEqual(await names(repository), { groups: ["New"], tags: ["newtag"] });
  for (const { id } of [live, trashed]) {
    assert.equal((await repository.getProfile(id))?.group, "New");
    assert.deepEqual((await repository.getProfile(id))?.tags, ["newtag"]);
  }
  repository.close();
});

test("a renamed default group stays the only default group", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "First" });
  await repository.updateGroup((await byName(repository.listGroups(), "默认")).id, { name: "Main" });
  await repository.updateProfile(profile.id, { notes: "edited" });
  // An existing environment can still be given a group of that name.
  await repository.updateProfile(profile.id, { group: "默认" });
  const groups = await repository.listGroups();
  assert.deepEqual(groups.filter((group) => group.isDefault).map((group) => group.name), ["Main"]);
  await repository.mergeGroup((await byName(repository.listGroups(), "默认")).id, groups.find((group) => group.isDefault)!.id);
  assert.deepEqual((await names(repository)).groups, ["Main"]);
  repository.close();
});

test("a database that already drifted keeps its renamed group and corrects the stored profiles", async () => {
  const directory = await makeTempDir();
  let repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "E1", group: "Old", tags: ["b", "a"] });
  const proxy = await repository.createProxy({ name: "Exit", scheme: "http", host: "old.example.test", port: "8080" });
  await repository.updateEnvironment(profile.id, { proxyId: proxy.id });
  const before = (await repository.getProfile(profile.id))!;
  repository.close();

  // What 1.0.24 left behind: only the relation rows were renamed, and a second default group exists.
  const raw = new DatabaseSync(path.join(directory, "cbpanel.sqlite"));
  raw.prepare("UPDATE groups SET name = 'New', is_default = 1 WHERE name = 'Old'").run();
  raw.prepare("UPDATE proxies SET host = 'new.example.test'").run();
  raw.prepare("INSERT INTO groups SELECT 'group-second', '默认', color, description, 9, status, 1, created_at, updated_at FROM groups LIMIT 1").run();
  raw.close();

  for (let start = 0; start < 2; start += 1) {
    repository = new SqlitePanelRepository({ dataDir: directory });
    const stored = (await repository.getProfile(profile.id))!;
    assert.equal(stored.group, "New");
    assert.deepEqual(stored.tags, ["b", "a"], "an unchanged tag set keeps its order");
    assert.equal(stored.proxy.host, "new.example.test");
    assert.equal(stored.updatedAt, before.updatedAt, "opening a database is not an edit");
    assert.deepEqual((await names(repository)).groups, ["New", "默认"]);
    assert.deepEqual((await repository.listGroups()).filter((group) => group.isDefault).map((group) => group.name), ["New"]);
    assert.equal((await repository.getEnvironment(profile.id))?.runtimeProfile.group, "New");
    repository.close();
  }
});

test("a database from before the registry still gets its groups, tags and environments", async () => {
  const directory = await makeTempDir();
  let repository = new SqlitePanelRepository({ dataDir: directory });
  const profile = await repository.createProfile({ name: "Legacy", group: "Team", tags: ["qa"] });
  repository.close();
  const raw = new DatabaseSync(path.join(directory, "cbpanel.sqlite"));
  raw.exec("DELETE FROM environment_tags; DELETE FROM browser_environments; DELETE FROM groups; DELETE FROM tags;");
  raw.close();

  repository = new SqlitePanelRepository({ dataDir: directory });
  assert.deepEqual(await names(repository), { groups: ["Team"], tags: ["qa"] });
  assert.equal((await repository.getEnvironment(profile.id))?.runtimeProfile.group, "Team");
  repository.close();
});

test("changes made while an environment is in the trash are there after its restore", async () => {
  const directory = await makeTempDir();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  for (const route of ["profile", "environment"] as const) {
    const profile = await repository.createProfile({ name: route, group: "Source", tags: ["source"] });
    const target = await repository.createGroup({ name: `Target ${route}` });
    const targetTag = await repository.createTag({ name: `target-${route}` });
    const proxy = await repository.createProxy({ name: "Exit", scheme: "http", host: "old.example.test", port: "8080" });
    await repository.updateEnvironment(profile.id, { proxyId: proxy.id });
    if (route === "profile") await repository.deleteProfile(profile.id);
    else await repository.softDeleteEnvironment(profile.id);
    await repository.updateProxy(proxy.id, { host: "new.example.test" });
    await repository.mergeGroup((await byName(repository.listGroups(), "Source")).id, target.id);
    await repository.mergeTag((await byName(repository.listTags(), "source")).id, targetTag.id);

    await repository.restoreEnvironment(profile.id);
    const restored = (await repository.getProfile(profile.id))!;
    assert.equal(restored.proxy.host, "new.example.test", route);
    assert.equal(restored.group, target.name);
    assert.deepEqual(restored.tags, [targetTag.name]);
    assert.equal((await names(repository)).groups.includes("Source"), false);
  }
  repository.close();
});

test("the environment row a package export reads carries bulk tag changes", async () => {
  const repository = new SqlitePanelRepository({ dataDir: await makeTempDir() });
  const profile = await repository.createProfile({ name: "Tagged", tags: ["qa"] });
  const tag = await repository.createTag({ name: "vip" });
  await repository.assignTags([profile.id], [tag.id]);
  assert.deepEqual((await repository.getEnvironment(profile.id))?.runtimeProfile.tags, ["qa", "vip"]);
  await repository.removeTags([profile.id], [tag.id]);
  assert.deepEqual((await repository.getEnvironment(profile.id))?.runtimeProfile.tags, ["qa"]);
  repository.close();
});

test("importing a masked export stores no mask and names the environments to complete", async () => {
  const repository = new SqlitePanelRepository({ dataDir: await makeTempDir() });
  const base = defaultProfile().proxy;
  const own = { ...base, enabled: true, raw: "http://u:SEC@h.example:9", host: "h.example", port: "9", username: "u", password: "SEC" };
  const file = [
    defaultProfile({ name: "Own", proxy: own }),
    defaultProfile({ name: "Library", proxy: { ...base, enabled: true, host: "1.2.3.4", port: "8080" } }),
    defaultProfile({ name: "None" }),
  ].map(maskProfileSecrets);
  const result = await repository.importProfiles(JSON.parse(JSON.stringify(file)));

  assert.equal(result.imported, 3);
  assert.deepEqual(result.credentialsRequired.map((item) => item.name), ["Own"]);
  const stored = new Map(result.profiles.map((profile) => [profile.name, profile]));
  assert.equal(result.credentialsRequired[0].id, stored.get("Own")?.id);
  assert.equal(JSON.stringify(result.profiles).includes("****"), false);
  assert.equal(stored.get("Library")?.proxy.raw, "");

  // The same mask sent back to the environment it came from keeps the real password.
  const real = await repository.createProfile({ name: "Real", proxy: own });
  const updated = await repository.updateProfile(real.id, maskProfileSecrets(real));
  assert.equal(updated.proxy.password, "SEC");
  assert.equal(updated.proxy.raw, own.raw);
  repository.close();
});

test("an import with an unsupported proxy scheme stores nothing", async () => {
  const repository = new SqlitePanelRepository({ dataDir: await makeTempDir() });
  await assert.rejects(
    repository.importProfiles([{ name: "Fine" }, { name: "Bad", proxy: { enabled: true, scheme: "socks4", host: "h", port: "1080" } }]),
    (error: unknown) => (error as { code?: string }).code === "PROFILE_IMPORT_PROXY_SCHEME_UNSUPPORTED",
  );
  assert.deepEqual(await repository.listProfiles(), []);
  await repository.importProfiles([{ name: "Null host", proxy: { enabled: true, host: null, port: "1080" } } as unknown as BrowserProfile]);
  assert.equal((await repository.listProfiles())[0].proxy.host, "");
  repository.close();
});

test("a new environment without a group of its own joins the renamed default group", async () => {
  const repository = new SqlitePanelRepository({ dataDir: await makeTempDir() });
  const first = await repository.createProfile({ name: "First" });
  assert.equal(first.group, "默认", "a fresh database still starts with the built-in group");
  const main = await byName(repository.listGroups(), "默认");
  await repository.updateGroup(main.id, { name: "Main" });

  const second = await repository.createEnvironment({ name: "Second", group: "默认" });
  assert.equal(second.groupId, main.id);
  assert.equal(second.runtimeProfile.group, "Main");
  assert.equal((await repository.createProfile({ name: "Third", group: "" })).group, "Main");
  await repository.importProfiles([defaultProfile({ name: "Imported" })]);
  await repository.createProfile({ name: "Named", group: "Team" });
  assert.deepEqual((await names(repository)).groups, ["Main", "Team"]);

  // Once a group carries the built-in name, that name means this group.
  const literal = await repository.createGroup({ name: "默认" });
  assert.equal((await repository.createEnvironment({ name: "Literal", group: "默认" })).groupId, literal.id);
  repository.close();
});

test("an environment given a proxy of its own leaves its library proxy", async () => {
  const directory = await makeTempDir();
  let repository = new SqlitePanelRepository({ dataDir: directory });
  const front = await repository.createProxy({ name: "Front", scheme: "http", host: "front.example.test", port: "3" });
  const library = await repository.createProxy({ name: "Library", scheme: "http", host: "lib.example.test", port: "1", username: "u", password: "SEC" });
  const base = defaultProfile().proxy;
  const patches: Array<[string, (current: BrowserProfile) => Partial<BrowserProfile>, boolean]> = [
    ["parts", () => ({ proxy: { ...base, enabled: true, host: "own.example.test", port: "9" } }), false],
    ["raw", () => ({ proxy: { ...base, enabled: true, raw: "http://own.example.test:9" } }), false],
    ["front", (current) => ({ proxy: { ...current.proxy, preProxyId: front.id } }), false],
    ["unchanged", (current) => current, true],
    ["masked", (current) => maskProfileSecrets(current), true],
    ["same as raw", (current) => ({ proxy: { ...current.proxy, raw: "http://u:SEC@lib.example.test:1" } }), true],
    ["notes", () => ({ notes: "edited" }), true],
  ];
  const expected: Array<{ id: string; label: string; bound: boolean; proxy: BrowserProfile["proxy"] }> = [];
  for (const [label, patch, bound] of patches) {
    const { id } = await repository.createEnvironment({ name: label });
    await repository.updateEnvironment(id, { proxyId: library.id });
    await repository.updateProfile(id, patch((await repository.getProfile(id))!));
    assert.equal((await repository.getEnvironment(id))?.proxyId, bound ? library.id : undefined, label);
    expected.push({ id, label, bound, proxy: (await repository.getProfile(id))!.proxy });
  }
  repository.close();

  repository = new SqlitePanelRepository({ dataDir: directory });
  for (const { id, label, bound, proxy } of expected) {
    const reopened = (await repository.getProfile(id))!.proxy;
    assert.equal(buildProxyUrl(reopened), buildProxyUrl(proxy), label);
    assert.equal(reopened.preProxyId, proxy.preProxyId, label);
    assert.equal(buildProxyUrl(reopened) === "http://u:SEC@lib.example.test:1", bound || label === "front", label);
  }
  repository.close();
});
