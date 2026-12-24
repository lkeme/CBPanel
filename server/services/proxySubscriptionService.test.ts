import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProfile } from "../../src/shared/profile";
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

async function makeHarness(bodies: Record<string, string | Error>, clock?: { now: Date }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-subscription-service-"));
  const repository = new SqlitePanelRepository({ dataDir: directory });
  await repository.initialize();
  const fetched: string[] = [];
  const service = new ProxySubscriptionService({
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
    assert.equal(after[0].preProxyId, "");
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, undefined);
    assert.equal((await repository.getEnvironment(environment.id))?.runtimeProfile.proxy.enabled, false);
    assert.equal((await repository.getProfile(environment.id))?.proxy.enabled, false);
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
    assert.equal(after.find((node) => node.id === plainC.id)?.preProxyId, "");
    assert.equal((await repository.getEnvironment(environment.id))?.proxyId, undefined);
    assert.equal((await repository.getProfile(environment.id))?.proxy.enabled, false);
    assert.equal((await repository.getProfile(environment.id))?.proxy.shareLink, "");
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
