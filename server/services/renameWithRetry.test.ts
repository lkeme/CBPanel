import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { renameWithRetry } from "./renameWithRetry";

function simulate(t: TestContext, platform: NodeJS.Platform, code: string, heldForMs: number) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
  const state = { attempts: 0, waited: 0 };
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, delay: number) => { state.waited += delay; queueMicrotask(callback); }) as typeof setTimeout);
  t.mock.method(fs, "rename", async () => {
    state.attempts += 1;
    if (state.waited < heldForMs) throw Object.assign(new Error(code), { code });
  });
  return state;
}

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`a Windows rename outlasts a scanner that answers ${code} for three seconds`, async (t) => {
    const state = simulate(t, "win32", code, 3_000);
    await renameWithRetry("from", "to");
    assert.ok(state.attempts > 1);
  });

  test(`${code} is final at once where it is not transient`, async (t) => {
    for (const platform of ["darwin", "linux"] as const) await t.test(platform, async (t) => {
      const state = simulate(t, platform, code, Infinity);
      await assert.rejects(renameWithRetry("from", "to"), { code });
      assert.deepEqual(state, { attempts: 1, waited: 0 });
    });
  });
}

test("a Windows rename gives up on a permanent denial and never retries another error", async (t) => {
  await t.test("permanent", async (t) => {
    const state = simulate(t, "win32", "EPERM", Infinity);
    await assert.rejects(renameWithRetry("from", "to"), { code: "EPERM" });
    assert.ok(state.waited < 5_000);
  });
  await t.test("missing", async (t) => {
    const state = simulate(t, "win32", "ENOENT", Infinity);
    await assert.rejects(renameWithRetry("from", "to"), { code: "ENOENT" });
    assert.equal(state.attempts, 1);
  });
});
