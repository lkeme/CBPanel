import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import type { ProxyEntity, ProxyImportResult, ProxySubscriptionEntity, ProxySubscriptionRefreshResult } from "../src/shared/entities";
import { startPanelHarness, type PanelHarness } from "./testing/httpHarness";

/**
 * Route contracts of remembered subscriptions, over HTTP against the real entry point, with a local
 * server standing in for the provider so the body can change between calls.
 */

const UUID = "b831381d-6324-4d53-ad4f-8cda48b30811";
const VLESS_A = `vless://${UUID}@a.example.com:443?security=tls&type=ws&path=%2Fws#Node%20A`;
const TROJAN_B = "trojan://secret@b.example.com:443?sni=b.example.com#Node%20B";
const SOCKS_C = "socks5://user:pass@10.0.0.9:1080#Plain%20C";

let panel: PanelHarness;
let provider: http.Server;
let providerUrl: string;
let body = [VLESS_A, TROJAN_B].join("\n");
let providerStatus = 200;

before(async () => {
  provider = http.createServer((_request, response) => {
    response.writeHead(providerStatus, { "content-type": "text/plain; charset=utf-8" });
    response.end(providerStatus === 200 ? body : "nope");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/sub?token=abc`;
  panel = await startPanelHarness();
});

after(async () => {
  await panel?.dispose();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
});

test("a remembered import creates the subscription, refreshes replace its members, and delete can take them along", async () => {
  const imported = await panel.request("POST", "/api/proxies/import-subscription", { url: providerUrl, remember: true, name: "Local provider", autoRefresh: true, refreshIntervalHours: 12 });
  assert.equal(imported.status, 201);
  const result = imported.body as ProxyImportResult;
  assert.equal(result.imported.length, 2);
  assert.equal(result.subscription?.name, "Local provider");
  assert.equal(result.subscription?.url, "");
  assert.equal(result.subscription?.urlHost, `127.0.0.1:${(provider.address() as AddressInfo).port}`);
  assert.equal(result.subscription?.autoRefresh, true);
  assert.equal(result.subscription?.refreshIntervalHours, 12);
  const subscriptionId = result.subscription!.id;

  const listed = await panel.request("GET", "/api/proxy-subscriptions");
  assert.equal(listed.status, 200);
  assert.equal((listed.body as ProxySubscriptionEntity[]).length, 1);
  assert.equal((listed.body as ProxySubscriptionEntity[])[0].url, "");
  const withSecrets = await panel.request("GET", `/api/proxy-subscriptions/${subscriptionId}?secrets=1`);
  assert.equal((withSecrets.body as ProxySubscriptionEntity).url, providerUrl);

  const state = await panel.request("GET", "/api/state");
  const proxies = (state.body as { proxies: ProxyEntity[]; proxySubscriptions: ProxySubscriptionEntity[] });
  assert.equal(proxies.proxySubscriptions.length, 1);
  assert.equal(proxies.proxies.filter((proxy) => proxy.subscriptionId === subscriptionId).length, 2);

  body = [TROJAN_B, SOCKS_C].join("\n");
  const refreshed = await panel.request("POST", `/api/proxy-subscriptions/${subscriptionId}/refresh`);
  assert.equal(refreshed.status, 200);
  const outcome = refreshed.body as { subscription: ProxySubscriptionEntity; result: ProxySubscriptionRefreshResult };
  assert.equal(outcome.result.added, 1);
  assert.equal(outcome.result.removed, 1);
  assert.equal(outcome.result.kept, 1);
  assert.equal(outcome.subscription.lastRefresh?.ok, true);
  const afterRefresh = (await panel.request("GET", "/api/proxies")).body as ProxyEntity[];
  assert.deepEqual(afterRefresh.filter((proxy) => proxy.subscriptionId === subscriptionId).map((proxy) => proxy.name).sort(), ["Node B", "Plain C"]);

  const renamed = await panel.request("PUT", `/api/proxy-subscriptions/${subscriptionId}`, { name: "Renamed", autoRefresh: false });
  assert.equal(renamed.status, 200);
  assert.equal((renamed.body as ProxySubscriptionEntity).name, "Renamed");
  assert.equal((renamed.body as ProxySubscriptionEntity).autoRefresh, false);

  const all = await panel.request("POST", "/api/proxy-subscriptions/refresh-all");
  assert.equal(all.status, 200);
  assert.equal((all.body as { results: Array<{ id: string; result: ProxySubscriptionRefreshResult }> }).results[0].result.ok, true);

  providerStatus = 500;
  const failed = await panel.request("POST", `/api/proxy-subscriptions/${subscriptionId}/refresh`);
  assert.equal(failed.status, 502);
  assert.equal((failed.body as { code?: string }).code, "PROXY_SUBSCRIPTION_FETCH_FAILED");
  const recorded = (await panel.request("GET", `/api/proxy-subscriptions/${subscriptionId}`)).body as ProxySubscriptionEntity;
  assert.equal(recorded.lastRefresh?.ok, false);
  providerStatus = 200;

  const deleted = await panel.request("DELETE", `/api/proxy-subscriptions/${subscriptionId}?proxies=delete`);
  assert.equal(deleted.status, 200);
  assert.equal((deleted.body as { deleted: string[] }).deleted.length, 2);
  assert.equal(((await panel.request("GET", "/api/proxy-subscriptions")).body as ProxySubscriptionEntity[]).length, 0);
  assert.equal(((await panel.request("GET", "/api/proxies")).body as ProxyEntity[]).length, 0);
});

test("editing exclusions affects the next refresh, including when the filter matches every node", async () => {
  body = [VLESS_A, TROJAN_B].join("\n");
  const response = await panel.request("POST", "/api/proxy-subscriptions", {
    url: providerUrl, excludeKeywords: "Node B",
  });
  assert.equal(response.status, 201);
  const { subscription, result } = response.body as { subscription: ProxySubscriptionEntity; result: ProxySubscriptionRefreshResult };
  const route = `/api/proxy-subscriptions/${subscription.id}`;
  try {
    assert.equal(result.filtered, 1);
    assert.equal(result.added, 1);
    const edited = await panel.request("PUT", route, { excludeKeywords: "Node A|Node B" });
    assert.equal(edited.status, 200);
    assert.equal(((await panel.request("GET", "/api/proxies")).body as ProxyEntity[]).length, 1);
    const refresh = await panel.request("POST", `${route}/refresh`);
    const { result: next } = refresh.body as { result: ProxySubscriptionRefreshResult };
    assert.equal(next.filtered, 2);
    assert.equal(next.removed, 1);
    assert.deepEqual(next.memberOrder, []);
    assert.deepEqual((await panel.request("GET", "/api/proxies")).body, []);
  } finally {
    await panel.request("DELETE", `${route}?proxies=delete`);
  }
});

test("an address that cannot be read is not remembered, and a plain import stays standalone", async () => {
  providerStatus = 500;
  const created = await panel.request("POST", "/api/proxy-subscriptions", { url: providerUrl });
  assert.equal(created.status, 502);
  assert.equal(((await panel.request("GET", "/api/proxy-subscriptions")).body as ProxySubscriptionEntity[]).length, 0);
  providerStatus = 200;

  body = VLESS_A;
  const plain = await panel.request("POST", "/api/proxies/import-subscription", { url: providerUrl });
  assert.equal(plain.status, 201);
  const result = plain.body as ProxyImportResult;
  assert.equal(result.subscription, undefined);
  assert.equal(result.imported[0].subscriptionId, "");
  assert.equal(result.imported[0].notes, `订阅：127.0.0.1:${(provider.address() as AddressInfo).port}`);

  const missing = await panel.request("POST", "/api/proxy-subscriptions/nope/refresh");
  assert.equal(missing.status, 404);
  const invalid = await panel.request("POST", "/api/proxy-subscriptions", { url: "not a url" });
  assert.equal(invalid.status, 400);
  assert.equal((invalid.body as { code?: string }).code, "PROXY_SUBSCRIPTION_URL_INVALID");
  await panel.request("DELETE", `/api/proxies/${result.imported[0].id}`);
});

test("a refresh that drops a bound node blocks the environment on every route until the user decides", async () => {
  body = [VLESS_A, TROJAN_B].join("\n");
  const created = await panel.request("POST", "/api/proxy-subscriptions", { url: providerUrl, name: "Provider" });
  const { subscription } = created.body as { subscription: ProxySubscriptionEntity };
  const node = ((await panel.request("GET", "/api/proxies")).body as ProxyEntity[]).find((proxy) => proxy.name === "Node A")!;
  const { id } = (await panel.request("POST", "/api/environments", { name: "Bound" })).body as { id: string };
  try {
    assert.equal((await panel.request("PUT", `/api/environments/${id}`, { proxyId: node.id })).status, 200);
    body = TROJAN_B;
    assert.equal((await panel.request("POST", `/api/proxy-subscriptions/${subscription.id}/refresh`)).status, 200);

    for (const kind of ["environments", "profiles"]) {
      const launch = await panel.request("POST", `/api/${kind}/${id}/launch`);
      assert.equal(launch.status, 409, kind);
      const refusal = launch.body as { code?: string; params?: unknown };
      assert.equal(refusal.code, "PROXY_REMOVED");
      assert.deepEqual(refusal.params, { proxy: "Node A", subscription: "Provider" });
      const preflight = (await panel.request("POST", `/api/${kind}/${id}/preflight`)).body as { ok: boolean; items: Array<{ id: string; severity: string }> };
      assert.equal(preflight.ok, false);
      assert.equal(preflight.items.find((item) => item.id === "proxy-config")?.severity, "fail");
    }
    const check = (await panel.request("POST", `/api/environments/${id}/network-check`)).body as { ok: boolean; error?: string };
    assert.equal(check.ok, false);
    assert.match(check.error ?? "", /Node A/);
    const copy = (await panel.request("POST", `/api/profiles/${id}/duplicate`)).body as { id: string };
    assert.equal(((await panel.request("POST", `/api/environments/${copy.id}/launch`)).body as { code?: string }).code, "PROXY_REMOVED");

    // Only the explicit flag makes an unbind mean "direct".
    const next = ((await panel.request("GET", "/api/proxies")).body as ProxyEntity[])[0];
    await panel.request("PUT", `/api/environments/${id}`, { proxyId: next.id });
    await panel.request("POST", `/api/proxies/${next.id}/replace-references`);
    assert.equal(((await panel.request("POST", `/api/environments/${id}/launch`)).body as { code?: string }).code, "PROXY_REMOVED");
    await panel.request("PUT", `/api/environments/${id}`, { proxyId: next.id });
    await panel.request("POST", `/api/proxies/${next.id}/replace-references`, { direct: true });
    const direct = (await panel.request("POST", `/api/environments/${id}/preflight`)).body as { items: Array<{ id: string; severity: string }> };
    assert.equal(direct.items.find((item) => item.id === "proxy-config")?.severity, "info");
  } finally {
    await panel.request("DELETE", `/api/proxy-subscriptions/${subscription.id}?proxies=delete`);
  }
});

test("an import over HTTP reports which environments lost their credentials", async () => {
  const imported = await panel.request("POST", "/api/environments", {
    name: "Masked source",
    proxy: { enabled: true, scheme: "http", raw: "http://u:SEC@h.example:9", host: "h.example", port: "9", username: "u", password: "SEC" },
  });
  assert.equal(imported.status, 201);
  const file = (await panel.request("GET", "/api/environments/export")).body as { environments: Array<{ name: string; runtimeProfile: { name: string } }> };
  const environments = file.environments.filter((item) => item.name === "Masked source");
  environments[0].runtimeProfile.name = "Masked copy";
  const result = await panel.request("POST", "/api/environments/import", { environments });
  assert.equal(result.status, 200);
  assert.deepEqual((result.body as { credentialsRequired: Array<{ name: string }> }).credentialsRequired.map((item) => item.name), ["Masked copy"]);
});

test("a refresh that drops a front proxy blocks the chained environment with that reason", async () => {
  body = [VLESS_A, TROJAN_B].join("\n");
  const created = await panel.request("POST", "/api/proxy-subscriptions", { url: providerUrl, name: "Fronts" });
  const { subscription } = created.body as { subscription: ProxySubscriptionEntity };
  const front = ((await panel.request("GET", "/api/proxies")).body as ProxyEntity[]).find((proxy) => proxy.name === "Node A")!;
  const exit = (await panel.request("POST", "/api/proxies", { name: "Exit", scheme: "socks5", host: "127.0.0.1", port: "9", preProxyId: front.id })).body as ProxyEntity;
  const { id } = (await panel.request("POST", "/api/environments", { name: "Chained" })).body as { id: string };
  try {
    assert.equal((await panel.request("PUT", `/api/environments/${id}`, { proxyId: exit.id })).status, 200);
    body = TROJAN_B;
    const refreshed = (await panel.request("POST", `/api/proxy-subscriptions/${subscription.id}/refresh`)).body as { result: ProxySubscriptionRefreshResult };
    assert.equal(refreshed.result.detached, 1);

    const check = (await panel.request("POST", `/api/environments/${id}/network-check`)).body as { ok: boolean; error?: string };
    assert.equal(check.ok, false);
    assert.match(check.error ?? "", /前置代理已不存在/);
    const direct = await panel.request("POST", `/api/proxies/${exit.id}/check`);
    assert.equal((direct.body as { code?: string }).code, "XRAY_PRE_PROXY_MISSING");
    const preflight = (await panel.request("POST", `/api/environments/${id}/preflight`)).body as { ok: boolean; items: Array<{ id: string; severity: string }> };
    assert.equal(preflight.ok, false);
    assert.equal(preflight.items.find((item) => item.id === "xray-pre-proxy")?.severity, "fail");
  } finally {
    await panel.request("DELETE", `/api/environments/${id}`);
    await panel.request("DELETE", `/api/trash/environments/${id}`);
    await panel.request("DELETE", `/api/proxies/${exit.id}`);
    await panel.request("DELETE", `/api/proxy-subscriptions/${subscription.id}?proxies=delete`);
  }
});

test("a front proxy with a front proxy of its own is refused in checks and in the preflight", async () => {
  const create = async (input: Record<string, unknown>) =>
    (await panel.request("POST", "/api/proxies", { scheme: "socks5", host: "127.0.0.1", port: "9", ...input })).body as ProxyEntity;
  const outer = await create({ name: "Outer" });
  const front = await create({ name: "Front", preProxyId: outer.id });
  const exit = await create({ name: "Exit", preProxyId: front.id });
  const { id } = (await panel.request("POST", "/api/environments", { name: "Two hops" })).body as { id: string };
  try {
    assert.equal((await panel.request("PUT", `/api/environments/${id}`, { proxyId: exit.id })).status, 200);
    const check = await panel.request("POST", `/api/proxies/${exit.id}/check`);
    assert.equal(check.status, 409);
    assert.equal((check.body as { code?: string }).code, "XRAY_PRE_PROXY_CHAINED");
    assert.deepEqual((check.body as { params?: unknown }).params, { proxy: "Front" });
    const network = (await panel.request("POST", `/api/environments/${id}/network-check`)).body as { ok: boolean; error?: string };
    assert.equal(network.ok, false);
    assert.match(network.error ?? "", /不支持多级代理链/);
    const preflight = (await panel.request("POST", `/api/environments/${id}/preflight`)).body as {
      ok: boolean; items: Array<{ id: string; severity: string; detail: unknown }>;
    };
    assert.equal(preflight.ok, false);
    const item = preflight.items.find((entry) => entry.id === "xray-pre-proxy");
    assert.equal(item?.severity, "fail");
    assert.deepEqual(item?.detail, { key: "error.preProxyChained", params: { proxy: "Front" } });

    // One level still resolves: the check gets as far as the engine, which is not installed here.
    const single = await panel.request("POST", `/api/proxies/${front.id}/check`);
    assert.equal((single.body as { code?: string }).code, "XRAY_ENGINE_MISSING");
  } finally {
    await panel.request("DELETE", `/api/environments/${id}`);
    await panel.request("DELETE", `/api/trash/environments/${id}`);
    for (const proxy of [exit, front, outer]) await panel.request("DELETE", `/api/proxies/${proxy.id}`);
  }
});

test("a disabled proxy is refused as a replacement and as a new binding over HTTP", async () => {
  const [used, disabled] = await Promise.all([
    { name: "Used", scheme: "http", host: "used.example", port: "1" },
    { name: "Off", scheme: "http", host: "off.example", port: "1", status: "disabled" },
  ].map(async (input) => (await panel.request("POST", "/api/proxies", input)).body as ProxyEntity));
  const { id } = (await panel.request("POST", "/api/environments", { name: "Disabled target" })).body as { id: string };
  try {
    await panel.request("PUT", `/api/environments/${id}`, { proxyId: used.id });
    for (const response of [
      await panel.request("POST", `/api/proxies/${used.id}/replace-references`, { targetId: disabled.id }),
      await panel.request("PUT", `/api/environments/${id}`, { proxyId: disabled.id }),
      await panel.request("POST", "/api/environments/batch-update", { environmentIds: [id], patch: { proxyId: disabled.id } }),
    ]) {
      assert.equal(response.status, 409);
      assert.equal((response.body as { code?: string }).code, "PROXY_DISABLED");
      assert.deepEqual((response.body as { params?: unknown }).params, { proxy: "Off" });
    }
  } finally {
    await panel.request("DELETE", `/api/environments/${id}`);
    await panel.request("DELETE", `/api/trash/environments/${id}`);
    for (const proxy of [used, disabled]) await panel.request("DELETE", `/api/proxies/${proxy.id}`);
  }
});
