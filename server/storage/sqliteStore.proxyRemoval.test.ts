import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { type BrowserProfile, defaultProfile } from "../../src/shared/profile";
import { pendingProxyRemoval } from "../../src/shared/proxyRemoval";
import { SqlitePanelRepository } from "./sqliteStore";

async function makeRepository(): Promise<{ directory: string; repository: SqlitePanelRepository }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-proxy-removal-"));
  return { directory, repository: new SqlitePanelRepository({ dataDir: directory }) };
}

/** An environment whose bound proxy was unbound and deleted by hand. */
async function makeBlocked(repository: SqlitePanelRepository, name = "Bound") {
  const proxy = await repository.createProxy({ name: "Exit", scheme: "http", host: "exit.example.test", port: "8080" });
  const environment = await repository.createEnvironment({ name });
  await repository.updateEnvironment(environment.id, { proxyId: proxy.id });
  await repository.replaceProxyReferences(proxy.id);
  await repository.deleteProxy(proxy.id);
  return environment.id;
}

async function removalOf(repository: SqlitePanelRepository, id: string) {
  const profile = await repository.getProfile(id);
  assert.ok(profile);
  return pendingProxyRemoval(profile.proxy);
}

test("a removed proxy survives restart, clone, trash, backup, JSON and package transfer", async () => {
  const { directory, repository } = await makeRepository();
  const id = await makeBlocked(repository);
  assert.equal((await removalOf(repository, id))?.proxyName, "Exit");
  assert.equal((await removalOf(repository, id))?.subscriptionName, "");
  repository.close();

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  assert.equal((await removalOf(reopened, id))?.proxyName, "Exit");
  assert.equal((await removalOf(reopened, (await reopened.duplicateEnvironment(id)).id))?.proxyName, "Exit");
  await reopened.updateProfile(id, { notes: "edited" });
  await reopened.deleteProfile(id);
  await reopened.restoreEnvironment(id);
  assert.equal((await removalOf(reopened, id))?.proxyName, "Exit");

  const target = (await makeRepository()).repository;
  await target.restoreFullBackupData(JSON.parse(JSON.stringify(await reopened.exportFullBackupData())));
  assert.equal((await removalOf(target, id))?.proxyName, "Exit");

  const importing = (await makeRepository()).repository;
  await importing.importProfiles(JSON.parse(JSON.stringify([await reopened.getProfile(id)])));
  assert.equal((await removalOf(importing, (await importing.listProfiles())[0].id))?.proxyName, "Exit");
  const environment = (await reopened.getEnvironment(id))!;
  const packaged = await importing.importEnvironmentPackage({
    environments: [environment], groups: await reopened.listGroups(), extensions: [],
  });
  assert.equal((await removalOf(importing, packaged.environments[0].id))?.proxyName, "Exit");
  for (const open of [reopened, target, importing]) open.close();
});

test("choosing a library proxy, an own proxy or a direct connection ends the removal", async () => {
  const { repository } = await makeRepository();
  const id = await makeBlocked(repository);
  const blocked = (await repository.getProfile(id))!;

  const next = await repository.createProxy({ name: "Next", scheme: "http", host: "next.example.test", port: "8080" });
  await repository.updateEnvironment(id, { ...blocked, proxyId: next.id });
  assert.equal(await removalOf(repository, id), undefined);
  assert.equal((await repository.getProfile(id))?.proxy.host, "next.example.test");

  await repository.replaceProxyReferences(next.id);
  await repository.updateEnvironment(id, { proxy: { ...blocked.proxy, host: "own.example.test", port: "1" }, proxyId: null });
  assert.equal(await removalOf(repository, id), undefined);
  assert.equal((await repository.getProfile(id))?.proxy.host, "own.example.test");

  await repository.updateEnvironment(id, { proxy: { ...blocked.proxy, enabled: false }, proxyId: null });
  const direct = (await repository.getProfile(id))!;
  assert.equal(direct.proxy.enabled, false);
  assert.equal(direct.proxy.removed, undefined);
  repository.close();
});

test("a requested direct connection does not reach environments in the trash", async () => {
  const { repository } = await makeRepository();
  const proxy = await repository.createProxy({ name: "Shared", scheme: "http", host: "shared.example.test", port: "8080" });
  const live = await repository.createEnvironment({ name: "Live" });
  const trashed = await repository.createEnvironment({ name: "Trashed" });
  for (const { id } of [live, trashed]) await repository.updateEnvironment(id, { proxyId: proxy.id });
  await repository.deleteProfile(trashed.id);
  await repository.replaceProxyReferences(proxy.id, undefined, { direct: true });
  assert.equal((await repository.getProfile(live.id))?.proxy.enabled, false);
  await repository.restoreEnvironment(trashed.id);
  assert.equal((await removalOf(repository, trashed.id))?.proxyName, "Shared");
  repository.close();
});

test("deleting a subscription keeps the proxies its environments use", async () => {
  const { repository } = await makeRepository();
  const subscription = await repository.createProxySubscription({ url: "https://sub.example.test/feed" });
  const proxy = await repository.createProxy({ name: "Member", scheme: "http", host: "m.example.test", port: "8080", subscriptionId: subscription.id });
  const environment = await repository.createEnvironment({ name: "Bound" });
  await repository.updateEnvironment(environment.id, { proxyId: proxy.id });
  await repository.deleteProxySubscription(subscription.id, { proxies: "delete" });
  assert.equal((await repository.getEnvironment(environment.id))?.proxyId, proxy.id);
  assert.equal((await repository.getProfile(environment.id))?.proxy.host, "m.example.test");
  repository.close();
});

test("a binding to a proxy that is gone changes nothing", async () => {
  const { repository } = await makeRepository();
  const id = await makeBlocked(repository);
  const stale = { ...defaultProfile().proxy, enabled: true, host: "exit.example.test", port: "8080" };
  await assert.rejects(
    repository.updateEnvironment(id, { proxy: stale, proxyId: "proxy-gone" }),
    (error: unknown) => (error as { status?: number }).status === 404,
  );
  assert.equal((await removalOf(repository, id))?.proxyName, "Exit");
  repository.close();
});

test("a disabled library proxy is refused as a replacement and as a new binding", async () => {
  const { repository } = await makeRepository();
  const used = await repository.createProxy({ name: "Used", scheme: "http", host: "used.example.test", port: "8080" });
  const disabled = await repository.createProxy({ name: "Off", scheme: "http", host: "off.example.test", port: "8080", status: "disabled" });
  const { id } = await repository.createEnvironment({ name: "Env" });
  await repository.updateEnvironment(id, { proxyId: used.id });
  const isRefused = (error: unknown) => {
    assert.equal((error as { status?: number }).status, 409);
    assert.equal((error as { code?: string }).code, "PROXY_DISABLED");
    return true;
  };
  const draft = { ...defaultProfile().proxy, enabled: true, host: "off.example.test", port: "8080" };
  await assert.rejects(repository.replaceProxyReferences(used.id, disabled.id), isRefused);
  await assert.rejects(repository.updateEnvironment(id, { proxy: draft, proxyId: disabled.id }), isRefused);
  assert.equal((await repository.getEnvironment(id))?.proxyId, used.id);
  assert.equal((await repository.getProfile(id))?.proxy.enabled, true);
  assert.equal((await repository.getProfile(id))?.proxy.host, "used.example.test");

  // Disabling the proxy of an environment still makes it direct, and that environment stays editable. A
  // request to use the disabled proxy is refused instead of being stored as a direct connection.
  await repository.updateProxy(used.id, { status: "disabled" });
  assert.equal((await repository.getProfile(id))?.proxy.enabled, false);
  const direct = (await repository.getProfile(id))!;
  await repository.updateEnvironment(id, { ...direct, notes: "edited", proxyId: used.id });
  assert.equal((await repository.getProfile(id))?.notes, "edited");
  await assert.rejects(repository.updateEnvironment(id, { proxy: { ...direct.proxy, enabled: true }, proxyId: used.id }), isRefused);
  await repository.updateProxy(used.id, { status: "enabled" });
  assert.equal((await repository.getProfile(id))?.proxy.enabled, true);
  repository.close();
});

/** Writes `enabled` straight into the stored copies of a profile, as another version of the panel left it. */
function storeProxyEnabled(directory: string, id: string, enabled: { profile: boolean; runtimeProfile: boolean }): void {
  const db = new DatabaseSync(path.join(directory, "cbpanel.sqlite"));
  for (const [table, column, value] of [
    ["profiles", "profile_json", enabled.profile],
    ["browser_environments", "runtime_profile_json", enabled.runtimeProfile],
  ] as const) {
    const row = db.prepare(`SELECT ${column} AS json FROM ${table} WHERE id = ?`).get(id) as { json: string };
    const profile = JSON.parse(row.json) as BrowserProfile;
    profile.proxy.enabled = value;
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(JSON.stringify(profile), id);
  }
  db.close();
}

test("an environment whose proxy was disabled while it was in the trash is blocked when it is restored", async () => {
  const { directory, repository } = await makeRepository();
  const proxy = await repository.createProxy({ name: "Shared", scheme: "http", host: "shared.example.test", port: "8080" });
  const ids: Record<string, string> = {};
  for (const name of ["Live", "Direct", "Trashed", "Back"]) {
    ids[name] = (await repository.createEnvironment({ name })).id;
    await repository.updateEnvironment(ids[name], { proxyId: proxy.id });
  }
  const groupId = (await repository.getEnvironment(ids.Trashed))!.groupId;
  await repository.softDeleteEnvironment(ids.Trashed);
  await repository.softDeleteEnvironment(ids.Back);
  await repository.updateProxy(proxy.id, { status: "disabled" });
  await repository.softDeleteEnvironment(ids.Direct);
  await repository.updateGroup(groupId, { name: "Renamed" });
  await repository.updateProxy(proxy.id, { notes: "edited" });
  repository.close();

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  for (const name of ["Live", "Direct"]) {
    if (name === "Direct") await reopened.restoreEnvironment(ids[name]);
    assert.equal((await reopened.getProfile(ids[name]))?.proxy.enabled, false, `${name}: the confirmation counted it`);
  }
  const restored = await reopened.restoreEnvironment(ids.Trashed);
  assert.equal(restored.proxyId, undefined);
  assert.equal(restored.deletedAt, undefined);
  for (const settings of [restored.runtimeProfile.proxy, (await reopened.getProfile(ids.Trashed))!.proxy]) {
    assert.equal(settings.enabled, true);
    assert.equal(settings.removed?.proxyName, "Shared");
    assert.equal(settings.removed?.disabled, true);
  }

  await reopened.updateProxy(proxy.id, { status: "enabled" });
  const back = await reopened.restoreEnvironment(ids.Back);
  assert.equal(back.proxyId, proxy.id, "nothing to ask once the proxy is enabled again");
  assert.equal(back.runtimeProfile.proxy.host, "shared.example.test");
  assert.equal(await removalOf(reopened, ids.Back), undefined);
  reopened.close();
});

test("a proxy that 1.0.24 disabled while an environment was in the trash blocks it as well", async () => {
  const { directory, repository } = await makeRepository();
  const proxy = await repository.createProxy({ name: "Shared", scheme: "http", host: "shared.example.test", port: "8080" });
  const { id } = await repository.createEnvironment({ name: "Trashed" });
  await repository.updateEnvironment(id, { proxyId: proxy.id });
  await repository.softDeleteEnvironment(id);
  await repository.updateProxy(proxy.id, { status: "disabled" });
  repository.close();
  storeProxyEnabled(directory, id, { profile: false, runtimeProfile: true });

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  await reopened.restoreEnvironment(id);
  assert.equal((await removalOf(reopened, id))?.disabled, true);
  reopened.close();
});

test("an environment that turns on its disabled library proxy never becomes direct by a later group rename", async () => {
  const { directory, repository } = await makeRepository();
  const proxy = await repository.createProxy({ name: "Used", scheme: "http", host: "used.example.test", port: "8080" });
  const { id, groupId } = await repository.createEnvironment({ name: "Env" });
  const stored = await repository.createEnvironment({ name: "Stored" });
  for (const environmentId of [id, stored.id]) await repository.updateEnvironment(environmentId, { proxyId: proxy.id });
  await repository.updateProxy(proxy.id, { status: "disabled" });
  const { proxy: settings } = (await repository.getProfile(id))!;
  await repository.updateProfile(id, { proxy: { ...settings, enabled: true } });
  assert.equal((await repository.getEnvironment(id))?.proxyId, undefined, "it keeps the endpoint as its own");
  repository.close();
  // Earlier versions accepted the same update and kept the binding.
  storeProxyEnabled(directory, stored.id, { profile: true, runtimeProfile: true });

  const reopened = new SqlitePanelRepository({ dataDir: directory });
  await reopened.updateGroup(groupId, { name: "Renamed" });
  for (const environmentId of [id, stored.id]) {
    const profile = (await reopened.getProfile(environmentId))!;
    assert.equal(profile.group, "Renamed");
    assert.equal(profile.proxy.enabled, true);
    assert.equal(profile.proxy.host, "used.example.test");
  }
  reopened.close();
});
