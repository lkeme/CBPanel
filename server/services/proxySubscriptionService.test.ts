import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProfile, preflightProfile, proxyRequiresXray } from "../../src/shared/profile";
import type { ProxyEntity } from "../../src/shared/entities";
import { pendingProxyRemoval } from "../../src/shared/proxyRemoval";
import { SqlitePanelRepository } from "../storage/sqliteStore";
import { ProxySubscriptionService, fetchSubscriptionBody, isRefreshDue, subscriptionNote } from "./proxySubscriptionService";

const UUID = "b831381d-6324-4d53-ad4f-8cda48b30811";
const VLESS_A = `vless://${UUID}@a.example.com:443?security=tls&type=ws&path=%2Fws#Node%20A`;
const VLESS_A_RENAMED = `vless://${UUID}@a.example.com:443?security=tls&type=ws&path=%2Fws#Node%20A%20v2`;
const TROJAN_B = "trojan://secret@b.example.com:443?sni=b.example.com#Node%20B";
const SOCKS_C = "socks5://user:pass@10.0.0.9:1080#Plain%20C";
const VMESS_D = `vmess://${Buffer.from(JSON.stringify({
  v: "2", ps: "Node D", add: "d.example.com", port: "443", id: UUID, aid: "0", scy: "auto", net: "ws", type: "none", host: "", path: "/vm", tls: "tls",
}), "utf8").toString("base64")}`;
const URL_A = "https://sub.example.com/api/v1/client?token=abc";

async function makeHarness(bodies: Record<string, string | Error>, clock?: { now: Date }, options: { engineInstalled?: () => Promise<boolean> } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-subscription-service-"));
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.initialize();
  const fetched: string[] = [];
  const service = new ProxySubscriptionService({
    ...options,
    repository,
    now: () => clock?.now ?? new Date(),
    log: () => {},
    fetchBody: async (url) => {
      fetched.push(url);
      const body = bodies[url];
      if (body === undefined) throw Object.assign(new Error(`订阅下载失败：HTTP 404`), { status: 502, code: "PROXY_SUBSCRIPTION_FETCH_FAILED" });
      if (body instanceof Error) throw body;
      return body;
    },
  });
  return {
    repository,
    service,
    fetched,
    bodies,
    async dispose() {
      repository.close();
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

test("remembering a subscription imports its nodes as members, and a refresh makes them match the address again", async () => {
  const bodies: Record<string, string> = { [URL_A]: [VLESS_A, TROJAN_B, SOCKS_C].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const result = await service.importSubscription(URL_A, { remember: { name: "Provider A", autoRefresh: true, refreshIntervalHours: 6 } });
    assert.equal(result.imported.length, 3);
    assert.equal(result.skipped, 0);
    assert.equal(result.subscription?.name, "Provider A");
    assert.equal(result.subscription?.url, "", "the list view never carries the token");
    assert.equal(result.subscription?.urlHost, "sub.example.com");
    assert.equal(result.subscription?.autoRefresh, true);
    assert.equal(result.subscription?.refreshIntervalHours, 6);
    assert.equal(result.subscription?.lastRefresh?.ok, true);
    assert.equal(result.subscription?.lastRefresh?.added, 3);
    const subscriptionId = result.subscription!.id;

    const members = (await repository.listProxies()).filter((proxy) => proxy.subscriptionId === subscriptionId);
    assert.equal(members.length, 3);
    assert.deepEqual(members.map((proxy) => proxy.notes), ["", "", ""], "members carry the subscription, not a note about it");
    assert.equal(members.find((proxy) => proxy.name === "Plain C")?.scheme, "socks5");

    // Remembering the same address again refreshes the existing subscription instead of duplicating it.
    const again = await service.importSubscription(URL_A, { remember: { name: "ignored" } });
    assert.equal(again.subscription?.id, subscriptionId);
    assert.equal(again.subscription?.name, "Provider A");
    assert.equal(again.imported.length, 0);
    assert.equal(again.skipped, 0, "no duplicate was skipped");
    assert.equal(again.kept, 3, "still-listed members are kept, not counted as duplicates");
    assert.equal((await repository.listProxySubscriptions()).length, 1);

    // The provider renames A, drops B and adds D.
    bodies[URL_A] = [VLESS_A_RENAMED, SOCKS_C, VMESS_D].join("\n");
    const refreshed = await service.refresh(subscriptionId);
    assert.equal(refreshed.result.ok, true);
    assert.equal(refreshed.result.added, 1);
    assert.equal(refreshed.result.kept, 2);
    assert.equal(refreshed.result.removed, 1);
    assert.equal(refreshed.result.detached, 0);
    assert.equal(refreshed.result.total, 3);
    assert.equal(refreshed.subscription.lastRefresh?.added, 1);

    const after = (await repository.listProxies({ includeSecrets: true })).filter((proxy) => proxy.subscriptionId === subscriptionId);
    assert.deepEqual(after.map((proxy) => proxy.name).sort(), ["Node A v2", "Node D", "Plain C"]);
    const socks = after.find((proxy) => proxy.name === "Plain C");
    assert.equal(socks?.username, "user");
    assert.equal(socks?.password, "pass");
    const renamed = after.find((proxy) => proxy.name === "Node A v2");
    assert.equal(renamed?.id, members.find((proxy) => proxy.name === "Node A")?.id, "a renamed node keeps its record");
    assert.equal(renamed?.shareLink, VLESS_A_RENAMED);
    assert.equal((await repository.listProxies()).some((proxy) => proxy.name === "Node B"), false);
  } finally {
    await harness.dispose();
  }
});

test("each subscription filters decoded names before deduplication using literal keywords", async () => {
  const notice = VLESS_A.replace("Node%20A", encodeURIComponent("剩余流量：20 GB"));
  const expires = TROJAN_B.replace("Node%20B", encodeURIComponent("2027-01-01 到期"));
  const invite = SOCKS_C.replace("Plain%20C", encodeURIComponent("欢迎加入 TG"));
  const second = "https://other.example.com/feed";
  const feed = [notice, expires, VLESS_A, invite, VMESS_D].join("\n");
  const harness = await makeHarness({ [URL_A]: Buffer.from(feed).toString("base64"), [second]: expires });
  try {
    const { service, repository } = harness;
    const first = await service.createSubscription({
      url: URL_A, excludeKeywords: "剩余流量|到期, 欢迎加入 ,.*|NODE D|node d||",
    });
    assert.equal(first.result.total, 5);
    assert.equal(first.result.filtered, 4);
    assert.equal(first.result.failed, 0);
    assert.equal(first.result.skipped, 0);
    assert.equal(first.result.added, 1);
    assert.deepEqual((await repository.listProxies()).map((node) => node.name), ["Node A"]);

    const other = await service.createSubscription({ url: second });
    assert.equal(other.result.filtered, 0);
    assert.equal(other.result.added, 1);
    assert.equal((await service.refresh(first.subscription.id)).result.filtered, 4);
    assert.equal((await repository.listProxies()).length, 2);
  } finally {
    await harness.dispose();
  }
});

test("only ASCII pipes and commas separate exclusion keywords", async () => {
  const harness = await makeHarness({ [URL_A]: [VLESS_A, TROJAN_B, SOCKS_C, VMESS_D].join("\n") });
  try {
    const { service } = harness;
    const { result } = await service.createSubscription({
      url: URL_A, excludeKeywords: "Node A，Node B|Node B\nPlain C,Node D｜Node A",
    });
    assert.equal(result.filtered, 0);
    assert.equal(result.added, 4);
  } finally {
    await harness.dispose();
  }
});

test("excluding existing members unbinds environments and chain fronts on the next refresh", async () => {
  const harness = await makeHarness({ [URL_A]: [VLESS_A, TROJAN_B, VMESS_D, SOCKS_C].join("\n") });
  try {
    const { service, repository } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    const proxies = await repository.listProxies();
    const a = proxies.find((node) => node.name === "Node A")!;
    const b = proxies.find((node) => node.name === "Node B")!;
    const c = proxies.find((node) => node.name === "Plain C")!;
    const environment = await repository.createEnvironment(defaultProfile({ name: "Bound env" }));
    await repository.updateEnvironment(environment.id, { proxyId: a.id });
    await repository.updateProxy(c.id, { preProxyId: b.id });
    await repository.updateProxySubscription(subscription.id, { excludeKeywords: "node" });
    assert.equal((await repository.listProxies()).length, 4);
    const { result } = await service.refresh(subscription.id);
    assert.equal(result.filtered, 3);
    assert.equal(result.detached, 1);
    assert.equal(result.removed, 3);
    assert.deepEqual(result.memberOrder, [c.id]);
    const after = await repository.listProxies();
    assert.deepEqual(after.map((node) => node.id), [c.id]);
    assert.equal(after[0].preProxyId, b.id, "the chain is not shortened to its target");
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, undefined);
    const removal = pendingProxyRemoval((await repository.getProfile(environment.id))!.proxy);
    assert.equal(removal?.proxyName, "Node A", "a filtered node blocks the environment instead of sending it direct");
    assert.equal(removal?.subscriptionName, "sub.example.com");
    assert.deepEqual((await repository.getEnvironment(environment.id))?.runtimeProfile.proxy.removed, removal);
  } finally {
    await harness.dispose();
  }
});

test("a fully filtered subscription synchronizes to an empty list and can be repopulated", async () => {
  const harness = await makeHarness({ [URL_A]: [TROJAN_B, VLESS_A].join("\n") });
  try {
    const { repository, service, bodies } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A, excludeKeywords: "到期" });
    const environment = await repository.createEnvironment(defaultProfile({ name: "Bound env" }));
    const [member] = await repository.listProxies();
    await repository.updateEnvironment(environment.id, { proxyId: member.id });
    bodies[URL_A] = SOCKS_C.replace("Plain%20C", encodeURIComponent("套餐到期"));
    const { result } = await service.refresh(subscription.id);
    assert.equal(result.filtered, 1);
    assert.equal(result.removalSkipped, undefined);
    assert.equal(result.removed, 2);
    assert.equal(result.detached, 1);
    assert.deepEqual(result.memberOrder, []);
    assert.deepEqual(await repository.listProxies(), []);
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, undefined);

    await repository.updateProxySubscription(subscription.id, { excludeKeywords: "" });
    const cleared = await service.refresh(subscription.id);
    assert.equal(cleared.result.filtered, 0);
    assert.equal(cleared.result.added, 1);
    assert.equal(cleared.result.removed, 0);
  } finally {
    await harness.dispose();
  }
});

test("a subscription keeps feed order across reorders, new nodes, duplicates, checks and failed refreshes", async () => {
  const bodies: Record<string, string | Error> = { [URL_A]: [TROJAN_B, VLESS_A, SOCKS_C].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const imported = await service.importSubscription(URL_A, { remember: { name: "Source" } });
    const id = imported.subscription!.id;
    const [b, a, c] = imported.imported;
    assert.deepEqual(imported.subscription?.lastRefresh?.memberOrder, [b.id, a.id, c.id]);

    bodies[URL_A] = [SOCKS_C, VMESS_D, VLESS_A_RENAMED, TROJAN_B, SOCKS_C].join("\n");
    const refreshed = await service.refresh(id);
    const d = (await repository.listProxies()).find((proxy) => proxy.name === "Node D")!;
    const order = [c.id, d.id, a.id, b.id];
    assert.deepEqual(refreshed.subscription.lastRefresh?.memberOrder, order);
    assert.equal(refreshed.result.added, 1);
    assert.equal(refreshed.result.kept, 3);
    await repository.saveProxyCheckResult(a.id, { ok: true, checkedAt: new Date().toISOString(), latencyMs: 25 });
    assert.deepEqual((await repository.getProxySubscription(id))?.lastRefresh?.memberOrder, order);

    bodies[URL_A] = new Error("network offline");
    await assert.rejects(service.refresh(id), /network offline/);
    assert.deepEqual((await repository.getProxySubscription(id))?.lastRefresh?.memberOrder, order);
    bodies[URL_A] = [TROJAN_B, SOCKS_C, "not a node"].join("\n");
    assert.deepEqual((await service.refresh(id)).result.memberOrder, [b.id, c.id, d.id, a.id]);
    bodies[URL_A] = [SOCKS_C, TROJAN_B].join("\n");
    assert.deepEqual((await service.refresh(id)).result.memberOrder, [c.id, b.id]);
  } finally {
    await harness.dispose();
  }
});

test("refresh keeps unchanged bindings and unbinds replaced or missing connections", async () => {
  const bodies = { [URL_A]: [VLESS_A, TROJAN_B, SOCKS_C].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    const members = await repository.listProxies();
    const nodeA = members.find((node) => node.name === "Node A")!;
    const nodeB = members.find((node) => node.name === "Node B")!;
    const plainC = members.find((node) => node.name === "Plain C")!;
    const environment = await repository.createEnvironment(defaultProfile({ name: "Bound env" }));
    await repository.updateEnvironment(environment.id, { proxyId: nodeA.id });
    await repository.updateProxy(plainC.id, { preProxyId: nodeB.id });

    // Reordering and changing a display name leave the connection intact.
    bodies[URL_A] = [SOCKS_C, VLESS_A_RENAMED, TROJAN_B].join("\n");
    const unchanged = await service.refresh(subscription.id);
    assert.equal(unchanged.result.kept, 3);
    assert.equal(unchanged.result.detached, 0);
    assert.deepEqual(unchanged.result.memberOrder, [plainC.id, nodeA.id, nodeB.id]);
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, nodeA.id);
    const kept = await repository.listProxies();
    assert.equal(kept.find((node) => node.id === plainC.id)?.preProxyId, nodeB.id);
    assert.equal(kept.find((node) => node.id === nodeA.id)?.name, "Node A v2");
    assert.ok(kept.every((node) => node.subscriptionId === subscription.id));

    // A changed endpoint keeps its display name, B vanishes and C still exists.
    bodies[URL_A] = [VLESS_A_RENAMED.replace("a.example.com", "replacement.example.com"), SOCKS_C].join("\n");
    const changed = await service.refresh(subscription.id);
    assert.equal(changed.result.detached, 1);
    assert.equal(changed.result.removed, 2);
    assert.equal(changed.result.added, 1);
    assert.equal(changed.result.kept, 1);
    const after = await repository.listProxies();
    assert.equal(after.length, 2);
    assert.ok(after.every((node) => node.subscriptionId === subscription.id));
    assert.ok(!after.some((node) => node.id === nodeA.id || node.id === nodeB.id));
    assert.ok(after.some((node) => node.host === "replacement.example.com"));
    assert.equal(after.find((node) => node.id === plainC.id)?.preProxyId, nodeB.id);
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, undefined);
    const profile = (await repository.getProfile(environment.id))!;
    assert.equal(pendingProxyRemoval(profile.proxy)?.proxyName, "Node A v2");
    assert.equal(profile.proxy.shareLink, "");
    assert.equal(preflightProfile(profile).ok, false);
  } finally {
    await harness.dispose();
  }
});

test("standalone proxies are never touched by a refresh, and a plain import of the address is adopted once remembered", async () => {
  const bodies: Record<string, string> = { [URL_A]: [VLESS_A, TROJAN_B].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const own = await repository.createProxy({ scheme: "xray", shareLink: VLESS_A, name: "My own A" });

    const plain = await service.importSubscription(URL_A);
    assert.equal(plain.subscription, undefined);
    assert.equal(plain.imported.length, 1, "A already exists as the user's own proxy");
    assert.equal(plain.skipped, 1);
    assert.equal(plain.imported[0].notes, subscriptionNote(URL_A));
    assert.equal(plain.imported[0].notes, "订阅：sub.example.com", "the note names the host, never the token");
    assert.equal(plain.imported[0].subscriptionId, "");

    const remembered = await service.importSubscription(URL_A, { remember: {} });
    assert.equal(remembered.adopted, 1, "the plain import's node joins the subscription");
    assert.equal(remembered.imported.length, 0);
    assert.equal(remembered.skipped, 1, "the user's own copy of A stays standalone");
    assert.equal(remembered.subscription?.name, "sub.example.com");
    const subscriptionId = remembered.subscription!.id;
    const adopted = (await repository.listProxies()).find((proxy) => proxy.id === plain.imported[0].id);
    assert.equal(adopted?.subscriptionId, subscriptionId);
    assert.equal(adopted?.notes, "");
    assert.deepEqual(remembered.subscription?.lastRefresh?.memberOrder, [adopted?.id]);

    bodies[URL_A] = VMESS_D;
    const refreshed = await service.refresh(subscriptionId);
    assert.equal(refreshed.result.removed, 1);
    assert.equal(refreshed.result.added, 1);
    const ownAfter = (await repository.listProxies()).find((proxy) => proxy.id === own.id);
    assert.equal(ownAfter?.name, "My own A");
    assert.equal(ownAfter?.subscriptionId, "");
  } finally {
    await harness.dispose();
  }
});

test("a failed read is recorded on the subscription and nothing is remembered for an unreadable address", async () => {
  const bodies: Record<string, string | Error> = { [URL_A]: [VLESS_A].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    await assert.rejects(service.createSubscription({ url: "https://down.example.com/sub" }), /HTTP 404/);
    assert.equal((await repository.listProxySubscriptions()).length, 0);
    await assert.rejects(service.createSubscription({ url: "ftp://sub.example.com/x" }), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROXY_SUBSCRIPTION_URL_INVALID");
      return true;
    });

    const created = await service.createSubscription({ url: URL_A });
    bodies[URL_A] = new Error("订阅下载失败：fetch failed");
    await assert.rejects(service.refresh(created.subscription.id), /fetch failed/);
    let subscription = await repository.getProxySubscription(created.subscription.id);
    assert.equal(subscription?.lastRefresh?.ok, false);
    assert.match(subscription?.lastRefresh?.error ?? "", /fetch failed/);
    assert.equal((await repository.listProxies()).length, 1, "a failed read changes no proxy");

    bodies[URL_A] = "<!DOCTYPE html><html><body>Please sign in</body></html>";
    await assert.rejects(service.refresh(created.subscription.id), /网页/);
    subscription = await repository.getProxySubscription(created.subscription.id);
    assert.match(subscription?.lastRefresh?.error ?? "", /网页/);
    assert.equal((await repository.listProxies()).length, 1);
  } finally {
    await harness.dispose();
  }
});

test("the scheduler only refreshes enabled auto-refresh subscriptions whose interval has elapsed", async () => {
  const URL_B = "https://other.example.com/sub";
  const URL_C = "https://manual.example.com/sub";
  const clock = { now: new Date("2026-09-08T00:00:00.000Z") };
  const bodies: Record<string, string> = { [URL_A]: VLESS_A, [URL_B]: TROJAN_B, [URL_C]: SOCKS_C };
  const harness = await makeHarness(bodies, clock);
  try {
    const { repository, service, fetched } = harness;
    const a = await service.createSubscription({ name: "A", url: URL_A, autoRefresh: true, refreshIntervalHours: 6 });
    const b = await service.createSubscription({ name: "B", url: URL_B, autoRefresh: true, refreshIntervalHours: 1 });
    await service.createSubscription({ name: "C", url: URL_C, autoRefresh: false, refreshIntervalHours: 1 });
    fetched.length = 0;

    assert.equal(isRefreshDue({ lastRefresh: undefined, refreshIntervalHours: 1 }, clock.now), true);
    assert.equal(isRefreshDue(a.subscription, clock.now), false);

    clock.now = new Date("2026-09-08T02:00:00.000Z");
    let results = await service.refreshAll({ onlyDue: true });
    assert.deepEqual(results.map((entry) => entry.name), ["B"]);
    assert.deepEqual(fetched, [URL_B]);

    clock.now = new Date("2026-09-08T07:00:00.000Z");
    await repository.updateProxySubscription(b.subscription.id, { status: "disabled" });
    fetched.length = 0;
    results = await service.refreshAll({ onlyDue: true });
    assert.deepEqual(results.map((entry) => entry.name), ["A"]);

    // A manual "refresh all" ignores the interval and the auto flag, but still skips disabled ones.
    fetched.length = 0;
    results = await service.refreshAll();
    assert.deepEqual(results.map((entry) => entry.name).sort(), ["A", "C"]);
    assert.equal(results.every((entry) => entry.result.ok), true);
  } finally {
    await harness.dispose();
  }
});

test("a subscription that cannot be parsed is never stored", async () => {
  const bodies: Record<string, string | Error> = { [URL_A]: "<!DOCTYPE html><html><body>Sign in</body></html>" };
  const harness = await makeHarness(bodies);
  try {
    await assert.rejects(harness.service.createSubscription({ name: "Broken", url: URL_A }), /网页/);
    assert.equal((await harness.repository.listProxySubscriptions()).length, 0, "a failed first read leaves no subscription");
    assert.equal((await harness.repository.listProxies()).length, 0);
    await assert.rejects(
      harness.service.importSubscription(URL_A, { remember: { name: "Broken" } }),
      /网页/,
    );
    assert.equal((await harness.repository.listProxySubscriptions()).length, 0);
  } finally {
    await harness.dispose();
  }
});

test("a refresh that cannot parse every line removes no member", async () => {
  const bodies: Record<string, string> = { [URL_A]: [VLESS_A, TROJAN_B, SOCKS_C].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const created = await harness.service.createSubscription({ name: "Provider A", url: URL_A });
    const subscriptionId = created.subscription.id;
    // A partial body: B is missing and one line is garbage. That is not proof B is gone, so the
    // refresh must keep it and say so instead of deleting it.
    bodies[URL_A] = [VLESS_A, "this line is not a node", VMESS_D].join("\n");
    const refreshed = await harness.service.refresh(subscriptionId);
    assert.equal(refreshed.result.ok, true);
    assert.equal(refreshed.result.failed, 1);
    assert.equal(refreshed.result.removalSkipped, true);
    assert.equal(refreshed.result.removed, 0);
    const members = (await harness.repository.listProxies()).filter((proxy) => proxy.subscriptionId === subscriptionId);
    assert.deepEqual(members.map((proxy) => proxy.name).sort(), ["Node A", "Node B", "Node D", "Plain C"]);
    assert.equal(refreshed.subscription.lastRefresh?.removalSkipped, true);

    // The next clean body may remove what it no longer lists.
    bodies[URL_A] = [VLESS_A, VMESS_D].join("\n");
    const clean = await harness.service.refresh(subscriptionId);
    assert.equal(clean.result.removalSkipped, undefined);
    assert.equal(clean.result.removed, 2);
  } finally {
    await harness.dispose();
  }
});

test("a Clash/mihomo YAML imports its proxies and reports the entries it cannot use", async () => {
  const clash = [
    "mixed-port: 7890",
    "proxy-providers:",
    "  remote:",
    "    type: http",
    "    url: https://example.com/sub?token=abc",
    "proxies:",
    "  - name: Node A",
    "    type: vless",
    `    uuid: ${UUID}`,
    "    server: a.example.com",
    "    port: 443",
    "    tls: true",
    "    network: ws",
    "    ws-opts:",
    "      path: /ws",
    "  - name: Unsupported",
    "    type: tuic",
    "    server: t.example.com",
    "    port: 443",
  ].join("\n");
  const harness = await makeHarness({});
  try {
    const result = await harness.service.importLinks(clash);
    assert.equal(result.total, 2);
    assert.equal(result.imported.length, 1);
    assert.equal(result.failedTotal, 1);
    assert.match(result.failed[0].link, /clash:tuic:Unsupported/);
    assert.equal(result.imported[0].name, "Node A");
    assert.equal(result.imported[0].scheme, "xray");
  } finally {
    await harness.dispose();
  }
});

test("a providers-only Clash body names the reason instead of reporting an empty list", async () => {
  const harness = await makeHarness({});
  try {
    await assert.rejects(
      harness.service.importLinks("proxy-providers:\n  a:\n    type: http\n    url: https://example.com/sub\n"),
      (error: unknown) => (error as { code?: string }).code === "PROXY_IMPORT_PROVIDERS_ONLY",
    );
  } finally {
    await harness.dispose();
  }
});

test("a failed download names the host and the OS reason without the token", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await assert.rejects(
    fetchSubscriptionBody(`http://127.0.0.1:${port}/sub?token=secret-token`),
    (error: unknown) => {
      const failed = error as Error & { code?: string; params?: Record<string, unknown> };
      assert.equal(failed.code, "PROXY_SUBSCRIPTION_FETCH_FAILED");
      assert.equal(failed.params?.reason, "refused");
      assert.equal(failed.params?.host, `127.0.0.1:${port}`);
      assert.equal(failed.message.includes("secret-token"), false, "the address's token never reaches the message");
      return true;
    },
  );
});

test("nodes the engine cannot run are reported with a reason, not stored, and do not hold up the removal of vanished members", async () => {
  const quic = "trojan://secret@quic.example.com:443?type=quic#Quic";
  const h2 = `vless://${UUID}@h2.example.com:443?type=h2&security=tls#H2`;
  const bodies: Record<string, string> = { [URL_A]: [VLESS_A, TROJAN_B, quic, h2].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const first = await service.importSubscription(URL_A, { remember: {} });
    assert.deepEqual(first.imported.map((proxy) => proxy.name), ["Node A", "Node B"]);
    assert.equal(first.failedTotal, 2);
    assert.deepEqual(first.failed.map((item) => item.unsupported), ["transport-quic", "transport-h2"]);
    assert.match(first.failed[0].error, /QUIC/);
    assert.equal(first.failed[0].link.includes("secret"), false);

    // An entry stored by an earlier version stays a member while the feed lists it.
    const stored = await repository.createProxy({ scheme: "xray", shareLink: quic, subscriptionId: first.subscription!.id });
    bodies[URL_A] = [VLESS_A, quic, h2].join("\n");
    const { result } = await service.refresh(first.subscription!.id);
    assert.equal(result.kept, 2);
    assert.equal(result.removed, 1);
    assert.equal(result.removalSkipped, undefined);
    assert.equal(result.failed, 1);
    assert.equal((await repository.listProxies()).some((proxy) => proxy.id === stored.id), true);

    await assert.rejects(service.importLinks(quic), { code: "PROXY_IMPORT_UNRECOGNIZED", message: /QUIC/ });
  } finally {
    await harness.dispose();
  }
});

const clashFeed = (...entries: Array<Record<string, unknown>>) => JSON.stringify({ proxies: entries }).replace(/^\{/, "").replace(/\}$/, "").replace('"proxies":', "proxies: ");

/** A subscription whose members are the given links or native entries, each bound to its own environment. */
async function makeBoundHarness(members: Array<Partial<ProxyEntity>>, options: { engineInstalled?: () => Promise<boolean> } = {}) {
  const harness = await makeHarness({}, undefined, options);
  const { repository } = harness;
  const subscription = await repository.createProxySubscription({ url: URL_A, name: "Provider" });
  const bound: Array<{ proxyId: string; environmentId: string }> = [];
  for (const member of members) {
    const proxy = await repository.createProxy({ ...member, subscriptionId: subscription.id });
    const environment = await repository.createEnvironment(defaultProfile({ name: `Env ${bound.length}` }));
    await repository.updateEnvironment(environment.id, { proxyId: proxy.id });
    bound.push({ proxyId: proxy.id, environmentId: environment.id });
  }
  return {
    ...harness,
    subscription,
    async refresh(...entries: Array<Record<string, unknown>>) {
      harness.bodies[URL_A] = clashFeed(...entries);
      return (await harness.service.refresh(subscription.id)).result;
    },
    /** Every environment still uses its proxy and nothing blocks its launch. */
    async assertBound() {
      for (const { proxyId, environmentId } of bound) {
        const environment = await repository.getEnvironment(environmentId);
        assert.equal(environment?.proxyId, proxyId);
        const proxy = environment!.runtimeProfile.proxy;
        assert.equal(pendingProxyRemoval(proxy), undefined);
        const report = preflightProfile(environment!.runtimeProfile, { binaryInstalled: true, xrayEngine: { installed: true, binaryPath: "/x/xray" } });
        assert.notEqual(report.items.find((item) => item.id === "proxy-config")?.severity, "fail");
      }
      return (await repository.listProxies({ includeSecrets: true })).sort((a, b) => a.name.localeCompare(b.name));
    },
  };
}

const vmessLink = (fields: Record<string, unknown>) => `vmess://${Buffer.from(JSON.stringify({
  v: "2", ps: "V", add: "v.example.com", port: "443", id: UUID, aid: "0", scy: "auto", net: "tcp", type: "none", host: "", path: "", tls: "tls", sni: "", alpn: "", fp: "", ...fields,
})).toString("base64")}`;
const VMESS_ENTRY = { name: "V", type: "vmess", server: "v.example.com", port: 443, uuid: UUID, tls: true, "skip-cert-verify": true };

test("a feed whose nodes all ask to skip certificate verification keeps working members and stays refreshable", async () => {
  // The second member is what the first refresh of a later build made of the same kind of node.
  const harness = await makeBoundHarness([
    { scheme: "xray", shareLink: vmessLink({}) },
    { scheme: "xray", shareLink: vmessLink({ ps: "W", add: "w.example.com", insecure: "1" }) },
  ]);
  try {
    const result = await harness.refresh(VMESS_ENTRY, { ...VMESS_ENTRY, name: "W", server: "w.example.com" }, { ...VMESS_ENTRY, name: "X", server: "x.example.com" });
    assert.deepEqual([result.ok, result.kept, result.added, result.removed, result.failed, result.insecureIgnored], [true, 2, 1, 0, 0, 3]);
    const proxies = await harness.assertBound();
    assert.deepEqual(proxies.map((proxy) => proxy.xrayNode?.unsupported), [undefined, undefined, undefined]);
    assert.equal((await harness.refresh(VMESS_ENTRY, { ...VMESS_ENTRY, name: "W", server: "w.example.com" })).removed, 1);
    await harness.assertBound();
  } finally {
    await harness.dispose();
  }
});

test("a feed of nothing but h2 nodes is readable while it lists a stored member", async () => {
  const h2 = (name: string) => ({ name, type: "vmess", server: `${name}.example.com`, port: 443, uuid: UUID, tls: true, network: "h2" });
  const stored = (name: string) => vmessLink({ ps: name, add: `${name}.example.com`, net: "h2" });
  const harness = await makeHarness({ [URL_A]: clashFeed(h2("a"), h2("c")) });
  try {
    const { repository, service } = harness;
    const subscription = await repository.createProxySubscription({ url: URL_A });
    // Nothing known yet: one clear error, as for any body without a usable node.
    await assert.rejects(service.refresh(subscription.id), { code: "PROXY_IMPORT_UNRECOGNIZED" });
    await assert.rejects(service.createSubscription({ url: "https://other.example.com/feed" }));
    for (const name of ["a", "b"]) await repository.createProxy({ scheme: "xray", shareLink: stored(name), subscriptionId: subscription.id });
    const { result } = await service.refresh(subscription.id);
    assert.deepEqual([result.kept, result.added, result.removed, result.failed], [1, 0, 1, 1]);
    assert.deepEqual((await repository.listProxies()).map((proxy) => proxy.name), ["a"]);
  } finally {
    await harness.dispose();
  }
});

test("an unusable feed leaves no new subscription behind", async () => {
  const harness = await makeHarness({ [URL_A]: `vless://${UUID}@h2.example.com:443?type=h2&security=tls#H2` });
  try {
    await assert.rejects(harness.service.createSubscription({ url: URL_A }), { code: "PROXY_IMPORT_UNRECOGNIZED" });
    await assert.rejects(harness.service.importSubscription(URL_A, { remember: {} }), { code: "PROXY_IMPORT_UNRECOGNIZED" });
    assert.deepEqual(await harness.repository.listProxySubscriptions(), []);
  } finally {
    await harness.dispose();
  }
});

test("a native https member stays the same member when its feed adds or drops a certificate fingerprint", async () => {
  const digest = "ab".repeat(32);
  const native = { scheme: "https" as const, name: "Q", host: "q.example.com", port: "443", username: "u", password: "p" };
  const entry = { name: "Q", type: "http", tls: true, server: "q.example.com", port: 443, username: "u", password: "p" };
  let engineInstalled = false;
  const harness = await makeBoundHarness([native], { engineInstalled: async () => engineInstalled });
  try {
    // Without the engine the pinned node could not run, so the working native proxy stays as it is.
    let result = await harness.refresh({ ...entry, fingerprint: digest });
    assert.deepEqual([result.kept, result.added, result.removed, result.detached], [1, 0, 0, 0]);
    let [proxy] = await harness.assertBound();
    assert.deepEqual([proxy.scheme, proxy.host, proxy.password], ["https", "q.example.com", "p"]);

    engineInstalled = true;
    result = await harness.refresh({ ...entry, fingerprint: digest });
    assert.deepEqual([result.kept, result.added, result.removed, result.detached], [1, 0, 0, 0]);
    [proxy] = await harness.assertBound();
    assert.equal(proxy.scheme, "xray");
    assert.match(proxy.shareLink, new RegExp(`^https://u:p@q\\.example\\.com:443\\?pcs=${digest}#Q$`));

    result = await harness.refresh(entry);
    assert.deepEqual([result.kept, result.added, result.removed, result.detached], [1, 0, 0, 0]);
    [proxy] = await harness.assertBound();
    assert.deepEqual([proxy.scheme, proxy.host, proxy.port, proxy.username, proxy.password, proxy.shareLink], ["https", "q.example.com", "443", "u", "p", ""]);

    // Other credentials are another node.
    result = await harness.refresh({ ...entry, password: "other", fingerprint: digest });
    assert.deepEqual([result.kept, result.added, result.removed, result.detached], [0, 1, 1, 1]);
  } finally {
    await harness.dispose();
  }
});

test("members keep their bindings when the feed's uTLS name or VLESS encryption was read differently before", async () => {
  const encryption = `mlkem768x25519plus.native.0rtt.${"A".repeat(43)}`;
  const harness = await makeBoundHarness([
    { scheme: "xray", shareLink: "trojan://p@t.example.com:443?type=tcp&fp=chrome&security=tls#A" },
    { scheme: "xray", shareLink: `vless://${UUID}@e.example.com:443?type=tcp&security=tls&encryption=none#B` },
  ]);
  try {
    const result = await harness.refresh(
      { name: "A", type: "trojan", server: "t.example.com", port: 443, password: "p", fingerprint: "chrome" },
      { name: "B", type: "vless", server: "e.example.com", port: 443, uuid: UUID, tls: true, encryption },
    );
    assert.deepEqual([result.kept, result.added, result.removed, result.detached], [2, 0, 0, 0]);
    const [, vless] = await harness.assertBound();
    assert.match(vless.shareLink, /encryption=mlkem768x25519plus/);
  } finally {
    await harness.dispose();
  }
});

test("two members that differ only in their uTLS name are still told apart when their pins change", async () => {
  const link = (fp: string) => `trojan://p@t.example.com:443?type=tcp&fp=${fp}&pcs=${"ab".repeat(32)}&security=tls#${fp}`;
  const entry = (fp: string) => ({ name: fp, type: "trojan", server: "t.example.com", port: 443, password: "p", "client-fingerprint": fp, fingerprint: "cd".repeat(32) });
  const harness = await makeBoundHarness([{ scheme: "xray", shareLink: link("chrome") }, { scheme: "xray", shareLink: link("firefox") }]);
  try {
    const result = await harness.refresh(entry("chrome"), entry("firefox"));
    assert.deepEqual([result.kept, result.added, result.removed], [2, 0, 0]);
    for (const proxy of await harness.assertBound()) assert.match(proxy.shareLink, new RegExp(`fp=${proxy.name}&pcs=(?:cd){32}`));
  } finally {
    await harness.dispose();
  }
});

test("a member that runs is not rewritten to a transport the engine has removed", async () => {
  const running = vmessLink({ type: "http", path: "/x" });
  const harness = await makeBoundHarness([{ scheme: "xray", shareLink: running }]);
  try {
    const result = await harness.refresh({ ...VMESS_ENTRY, network: "h2", "h2-opts": { path: "/x" } }, { ...VMESS_ENTRY, name: "Other", server: "o.example.com" });
    assert.deepEqual([result.kept, result.added, result.removed], [1, 1, 0]);
    assert.equal((await harness.assertBound()).find((proxy) => proxy.name === "V")?.shareLink, running);
  } finally {
    await harness.dispose();
  }
});

/** A harness whose next download waits until the test lets it finish. */
async function makeHeldHarness(bodies: Record<string, string>) {
  const harness = await makeHarness({});
  const { repository } = harness;
  let started: () => void = () => {};
  let release: () => void = () => {};
  let hold = false;
  const fetched: string[] = [];
  const service = new ProxySubscriptionService({
    repository,
    log: () => {},
    fetchBody: async (url) => {
      fetched.push(url);
      const body = bodies[url];
      if (hold) {
        hold = false;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        started();
        await gate;
      }
      return body;
    },
  });
  return {
    ...harness,
    service,
    fetched,
    /** Runs `change` while the refresh is downloading, then lets the download finish. */
    async refreshDuring(id: string, change: () => Promise<unknown>) {
      hold = true;
      const downloading = new Promise<void>((resolve) => { started = resolve; });
      const refresh = service.refresh(id);
      refresh.catch(() => undefined);
      await downloading;
      await change();
      release();
      return refresh;
    },
  };
}

test("deleting a subscription while it downloads does not bring its nodes back", async () => {
  const harness = await makeHeldHarness({ [URL_A]: [VLESS_A, TROJAN_B].join("\n") });
  try {
    const { service, repository } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    await assert.rejects(
      harness.refreshDuring(subscription.id, () => repository.deleteProxySubscription(subscription.id, { proxies: "delete" })),
      (error: unknown) => (error as { status?: number }).status === 404,
    );
    assert.deepEqual(await repository.listProxies(), []);
    assert.deepEqual(await repository.listProxySubscriptions(), []);
  } finally {
    await harness.dispose();
  }
});

test("members stored by an older Clash conversion, or whose certificate pin changed, keep their identity and bindings", async () => {
  const pin = (byte: string) => byte.repeat(32);
  const oldPinned = `trojan://p@pin.example.com:443?type=tcp&fp=chrome&security=tls#Pinned`;
  const oldHttp = `vmess://${Buffer.from(JSON.stringify({
    v: "2", ps: "Http", add: "http.example.com", port: "80", id: UUID, aid: "0", scy: "auto", net: "http", type: "none", host: "", path: "/x", tls: "",
  }), "utf8").toString("base64")}`;
  const clash = (fingerprint: string) => `
proxies:
  - { name: Pinned, type: trojan, server: pin.example.com, port: 443, password: p, client-fingerprint: chrome, fingerprint: "${fingerprint}" }
  - { name: Http, type: vmess, server: http.example.com, port: 80, uuid: ${UUID}, network: http, http-opts: { path: [/x], headers: { Host: [cdn.example.com] } } }
`;
  const bodies: Record<string, string> = { [URL_A]: [oldPinned, oldHttp].join("\n") };
  const harness = await makeHarness(bodies);
  try {
    const { repository, service } = harness;
    const subscription = await repository.createProxySubscription({ url: URL_A });
    const pinned = await repository.createProxy({ scheme: "xray", shareLink: oldPinned, subscriptionId: subscription.id });
    const http = await repository.createProxy({ scheme: "xray", shareLink: oldHttp, subscriptionId: subscription.id });
    const environment = await repository.createEnvironment(defaultProfile({ name: "Bound env" }));
    await repository.updateEnvironment(environment.id, { proxyId: pinned.id });

    for (const digest of [pin("ab"), pin("cd")]) {
      bodies[URL_A] = clash(digest);
      const { result } = await service.refresh(subscription.id);
      assert.deepEqual([result.kept, result.added, result.removed, result.detached], [2, 0, 0, 0]);
      const after = await repository.listProxies({ includeSecrets: true });
      assert.deepEqual(after.map((proxy) => proxy.id).sort(), [pinned.id, http.id].sort());
      assert.ok(after.every((proxy) => proxy.subscriptionId === subscription.id));
      assert.match(after.find((proxy) => proxy.id === pinned.id)?.shareLink ?? "", new RegExp(`pcs=${digest}`));
      assert.equal(after.find((proxy) => proxy.id === http.id)?.xrayNode?.network, "tcp");
      assert.equal((await repository.getEnvironment(environment.id))?.proxyId, pinned.id);
    }
  } finally {
    await harness.dispose();
  }
});

test("an address or a filter edited during the download is the one that applies", async () => {
  const moved = "https://moved.example.com/feed";
  const harness = await makeHeldHarness({ [URL_A]: [VLESS_A, TROJAN_B].join("\n"), [moved]: [SOCKS_C, VMESS_D].join("\n") });
  try {
    const { service, repository } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    const filtered = await harness.refreshDuring(subscription.id, () => repository.updateProxySubscription(subscription.id, { excludeKeywords: "Node B" }));
    assert.equal(filtered.result.filtered, 1);
    assert.deepEqual((await repository.listProxies()).map((node) => node.name), ["Node A"]);

    harness.fetched.length = 0;
    await harness.refreshDuring(subscription.id, () => repository.updateProxySubscription(subscription.id, { url: moved }));
    assert.deepEqual(harness.fetched, [URL_A, moved]);
    assert.deepEqual((await repository.listProxies()).map((node) => node.name).sort(), ["Node D", "Plain C"]);
  } finally {
    await harness.dispose();
  }
});

test("a plan for another address or a missing subscription changes nothing", async () => {
  const harness = await makeHarness({ [URL_A]: VLESS_A });
  try {
    const { service, repository } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    const [member] = await repository.listProxies();
    const plan = { url: "https://old.example.com/", creates: [{ scheme: "http" as const, host: "h", port: "1" }], updates: [], removals: [member.id] };
    await assert.rejects(repository.applyProxySubscriptionPlan(subscription.id, plan), (error: unknown) => (error as { code?: string }).code === "PROXY_SUBSCRIPTION_CHANGED");
    await assert.rejects(repository.applyProxySubscriptionPlan("missing", plan), (error: unknown) => (error as { status?: number }).status === 404);
    // A node that cannot be stored makes the reading incomplete, so nothing is removed on its word.
    const partial = await repository.applyProxySubscriptionPlan(subscription.id, { ...plan, url: URL_A, creates: [{ scheme: "http", host: "", port: "" }] });
    assert.ok(partial.created[0] instanceof Error);
    assert.equal(partial.removed, 0);
    assert.deepEqual((await repository.listProxies()).map((node) => node.id), [member.id]);
  } finally {
    await harness.dispose();
  }
});

test("a refresh that replaces many nodes reads each environment a bounded number of times", async () => {
  const feed = (token: string) => Array.from({ length: 120 }, (_, index) => `trojan://${token}@n${index}.example.com:443#N${index}`).join("\n");
  const harness = await makeHarness({ [URL_A]: feed("old") });
  try {
    const { service, repository, bodies } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    for (let index = 0; index < 10; index += 1) await repository.createEnvironment(defaultProfile({ name: `Env ${index}` }));
    let reads = 0;
    const spied = repository as unknown as { environmentFromRow: (row: unknown) => unknown };
    const original = spied.environmentFromRow.bind(repository);
    spied.environmentFromRow = (row) => { reads += 1; return original(row); };
    bodies[URL_A] = feed("new");
    const { result } = await service.refresh(subscription.id);
    assert.equal(result.removed, 120);
    assert.ok(reads <= 20, `${reads} environment reads for 10 environments`);
  } finally {
    await harness.dispose();
  }
});

test("a base64-encoded Clash YAML is decoded before it is parsed", async () => {
  const yaml = `proxies:\n  - name: Node A\n    type: trojan\n    server: a.example.com\n    port: 443\n    password: secret\n`;
  const harness = await makeHarness({});
  try {
    const result = await harness.service.importLinks(Buffer.from(yaml).toString("base64"));
    assert.deepEqual(result.imported.map((node) => node.name), ["Node A"]);
  } finally {
    await harness.dispose();
  }
});

test("a refresh that drops a front proxy counts it when an environment used it, and keeps the chain", async () => {
  const harness = await makeHarness({ [URL_A]: [VLESS_A, TROJAN_B, VMESS_D].join("\n") });
  try {
    const { repository, service, bodies } = harness;
    const { subscription } = await service.createSubscription({ url: URL_A });
    const proxies = await repository.listProxies();
    const front = proxies.find((node) => node.name === "Node A")!;
    const ownFront = proxies.find((node) => node.name === "Node B")!;
    const exit = await repository.createProxy({ name: "Exit", scheme: "socks5", host: "10.0.0.5", port: "1080", preProxyId: front.id });
    const bound = await repository.createEnvironment(defaultProfile({ name: "Bound" }));
    await repository.updateEnvironment(bound.id, { proxyId: exit.id });
    const own = await repository.createEnvironment(defaultProfile({
      name: "Own", proxy: { ...defaultProfile().proxy, enabled: true, scheme: "socks5", host: "10.0.0.6", port: "1080", preProxyId: ownFront.id },
    }));
    // A direct environment that still carries a front proxy id does not use it.
    await repository.createEnvironment(defaultProfile({
      name: "Direct", proxy: { ...defaultProfile().proxy, preProxyId: proxies.find((node) => node.name === "Node D")!.id },
    }));

    bodies[URL_A] = SOCKS_C;
    const { result } = await service.refresh(subscription.id);
    assert.equal(result.removed, 3);
    assert.equal(result.detached, 2);
    assert.equal((await repository.getEnvironment(bound.id))?.proxyId, exit.id);
    for (const [id, preProxyId] of [[bound.id, front.id], [own.id, ownFront.id]]) {
      const profile = (await repository.getProfile(id))!;
      assert.equal(profile.proxy.preProxyId, preProxyId);
      assert.equal(proxyRequiresXray(profile.proxy), true, "the launch still has to resolve the front proxy");
    }
  } finally {
    await harness.dispose();
  }
});
