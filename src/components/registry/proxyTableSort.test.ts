import assert from "node:assert/strict";
import test from "node:test";
import type { ProxyEntity, ProxySubscriptionEntity } from "../../shared/entities";
import type { ModuleStat } from "./registryStats";
import { nextProxySort, sortProxyRows, type ProxySort } from "./proxyTableSort";

function proxy(id: string, name: string, source: string, day: number, latency?: number): ProxyEntity {
  const createdAt = `2026-01-0${day}T00:00:00Z`;
  return {
    id, name, subscriptionId: source, createdAt, updatedAt: createdAt,
    host: "example.com", scheme: "socks5", port: "1080", username: "", password: "", bypass: "",
    notes: "", status: "enabled", shareLink: "", preProxyId: "", ipStrategy: "auto", utlsFingerprint: "",
    lastCheck: latency === undefined ? undefined : { ok: latency >= 0, latencyMs: latency, checkedAt: createdAt },
  };
}

const proxies = [
  proxy("b1", "US 2", "b", 3, 42),
  proxy("a1", "US 1", "a", 1, 105),
  proxy("m2", "US 3", "", 4, -1),
  proxy("a2", "US 10", "a", 2, 0),
  proxy("m1", "US 11", "", 1),
];
const stats = proxies.map(({ id, name }) => ({ id, name, count: id === "b1" ? 4 : 0, running: 0 }));
const sources = [
  { id: "a", name: "Provider", lastRefresh: { memberOrder: ["a2", "a1", "m2"] } },
  { id: "b", name: "Provider", lastRefresh: { memberOrder: ["b1"] } },
] as ProxySubscriptionEntity[];

function ids(sort: ProxySort, rows: ModuleStat[] = stats, subscriptions = sources): Array<string | undefined> {
  return sortProxyRows(rows, new Map(proxies.map((item) => [item.id, item])), subscriptions, sort, "zh-CN").map((item) => item.id);
}

test("source groups use subscription IDs and ignore stale membership, binding counts and database order", () => {
  const expected = ["m1", "m2", "a2", "a1", "b1"];
  assert.deepEqual(ids("source"), expected);
  assert.deepEqual(ids("source", [...stats].reverse()), expected);
  assert.deepEqual(ids("source", stats, sources.map((source) => ({ ...source, lastRefresh: undefined }))),
    ["m1", "m2", "a1", "a2", "b1"]);
  assert.deepEqual(stats.map((row) => row.id), proxies.map((item) => item.id));
});

test("column sorts are natural, stable and leave missing latency at the end in both directions", () => {
  assert.deepEqual(ids("name-asc"), ["a1", "b1", "m2", "a2", "m1"]);
  assert.deepEqual(ids("name-desc"), ["m1", "a2", "m2", "b1", "a1"]);
  assert.equal(ids("references-desc")[0], "b1");
  assert.deepEqual(ids("latency-asc"), ["a2", "b1", "a1", "m2", "m1"]);
  assert.deepEqual(ids("latency-desc"), ["a1", "b1", "a2", "m2", "m1"]);
  assert.equal(ids("created-desc")[0], "m2");
  assert.equal(nextProxySort("source", "references"), "references-desc");
  assert.equal(nextProxySort("references-desc", "references"), "references-asc");
  assert.equal(nextProxySort("references-desc", "name"), "name-asc");
});
