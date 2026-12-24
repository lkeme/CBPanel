import assert from "node:assert/strict";
import test from "node:test";
import { ProxyCheckPool } from "./proxyCheckPool";

test("39 checks share ten slots with other batches and refill without waiting for a slow node", async () => {
  const pool = new ProxyCheckPool();
  const ids = Array.from({ length: 39 }, (_, index) => String(index));
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const check = async (id: string) => {
    started.push(id);
    peak = Math.max(peak, ++active);
    if (id === "0") await slow;
    else await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return id;
  };

  const first = pool.run(ids, new AbortController().signal, check);
  const second = pool.run(["other"], new AbortController().signal, check);
  await second;
  assert.equal(started[10], "other");
  assert.ok(started.includes("10"));
  releaseSlow();
  assert.deepEqual(await first, ids);
  assert.equal(peak, 10);
  assert.equal(active, 0);
});

test("cancelling a waiting batch removes its workers and returns capacity to later checks", async () => {
  const pool = new ProxyCheckPool();
  const ids = Array.from({ length: 10 }, (_, index) => String(index));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const active = pool.run(ids, new AbortController().signal, () => gate);
  const cancelled = new AbortController();
  let runs = 0;
  const waiting = pool.run(ids, cancelled.signal, async () => runs++);
  cancelled.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  release();
  await active;
  assert.deepEqual(await pool.run(ids, new AbortController().signal, async (id) => id), ids);
  assert.equal(runs, 0);
});
