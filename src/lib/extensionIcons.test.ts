import assert from "node:assert/strict";
import test from "node:test";

import { loadExtensionIcon, peekExtensionIcon } from "./extensionIcons";

const UPDATED_AT = "2026-08-27T00:00:00.000Z";
const DATA_URL = "data:image/png;base64,AA==";

async function withResponses(responses: Array<() => Response>, run: (calls: () => number) => Promise<void>): Promise<void> {
  const runtime = globalThis as { window?: unknown; fetch: typeof fetch };
  const previous = { window: runtime.window, fetch: runtime.fetch };
  let calls = 0;
  runtime.window = { __CBPANEL_API_TOKEN__: "test-token", __CBPANEL_API_BASE_URL__: "http://127.0.0.1" };
  runtime.fetch = (async () => responses[Math.min(calls++, responses.length - 1)]!()) as typeof fetch;
  try {
    await run(() => calls);
  } finally {
    runtime.window = previous.window;
    runtime.fetch = previous.fetch;
  }
}

const icon = () => new Response(JSON.stringify({ mime: "image/png", data: "AA==" }), { status: 200 });
const failure = (status: number) => () => new Response(JSON.stringify({ error: "failed" }), { status });

for (const [name, first] of [
  ["a network error", () => { throw new TypeError("Failed to fetch"); }],
  ["a server error", failure(503)],
  ["a rejected token", failure(401)],
] as const) {
  test(`${name} is not remembered as a missing icon`, async () => {
    await withResponses([first, icon], async (calls) => {
      assert.equal(await loadExtensionIcon(name, UPDATED_AT), null);
      assert.equal(peekExtensionIcon(name, UPDATED_AT), undefined);
      assert.equal(await loadExtensionIcon(name, UPDATED_AT), DATA_URL);
      assert.equal(await loadExtensionIcon(name, UPDATED_AT), DATA_URL);
      assert.equal(calls(), 2);
    });
  });
}

for (const [name, first] of [
  ["no icon", () => new Response(null, { status: 204 })],
  ["an unusable icon", failure(400)],
  ["a missing icon file", failure(404)],
] as const) {
  test(`${name} is remembered`, async () => {
    await withResponses([first, icon], async (calls) => {
      assert.equal(await loadExtensionIcon(name, UPDATED_AT), null);
      assert.equal(await loadExtensionIcon(name, UPDATED_AT), null);
      assert.equal(calls(), 1);
    });
  });
}
