import assert from "node:assert/strict";
import test from "node:test";

import type { TranslationKey } from "../i18n";
import { runProxyBatchCheck, type ProxyBatchProgress } from "./useProxyActions";

const t = (key: TranslationKey, params?: Record<string, string | number>) => (
  params ? `${key}:${Object.entries(params).map(([name, value]) => `${name}=${value}`).join(",")}` : key
);

function streamResponse(lines: string[], options: { onChunk?: (index: number) => void; hold?: Promise<void> } = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const [index, line] of lines.entries()) {
        options.onChunk?.(index);
        controller.enqueue(encoder.encode(`${line}\n`));
        await new Promise((resolve) => setImmediate(resolve));
      }
      await options.hold;
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
}

async function withBrowserGlobals(work: () => Promise<void>): Promise<void> {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { __CBPANEL_API_BASE_URL__: "http://127.0.0.1:4173", __CBPANEL_API_TOKEN__: "test-token" },
  });
  try {
    await work();
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("a completed streamed batch reports progress, coalesces refreshes and returns the final counts", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; body: unknown; signal: AbortSignal | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)), signal: init?.signal ?? undefined });
      return streamResponse([
        JSON.stringify({ started: 1 }),
        JSON.stringify({ id: "a", result: { ok: true } }),
        JSON.stringify({ started: 2 }),
        JSON.stringify({ id: "b", result: { ok: false } }),
        JSON.stringify({ done: true }),
      ]);
    }) as typeof fetch;
    try {
      const progress: ProxyBatchProgress[] = [];
      const refreshCalls: Array<AbortSignal | undefined> = [];
      const result = await runProxyBatchCheck({
        ids: ["a", "b"],
        signal: new AbortController().signal,
        onProgress: (value) => progress.push(value),
        refresh: async (signal) => { refreshCalls.push(signal); },
        t,
        now: () => 1234,
      });

      assert.deepEqual(result, { outcome: "completed", ok: 1, failed: 1 });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "http://127.0.0.1:4173/api/proxies/batch/check");
      assert.deepEqual(requests[0].body, { ids: ["a", "b"], progress: true });
      assert.equal(requests[0].signal?.aborted, false);
      assert.equal(progress[0].total, 2);
      assert.equal(progress[0].startedAt, 1234);
      assert.equal(progress.at(-1)?.started, 2);
      assert.equal(progress.at(-1)?.ok, 1);
      assert.equal(progress.at(-1)?.failed, 1);
      assert.ok(refreshCalls.length >= 1, "each result asks for a state reconciliation");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("a stream that ends without done is an interrupted batch, not a silent success", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => streamResponse([
      JSON.stringify({ started: 1 }),
      JSON.stringify({ id: "a", result: { ok: true } }),
    ])) as typeof fetch;
    try {
      const result = await runProxyBatchCheck({
        ids: ["a", "b"],
        signal: new AbortController().signal,
        onProgress: () => undefined,
        refresh: async () => undefined,
        t,
      });
      assert.equal(result.outcome, "error");
      if (result.outcome === "error") {
        assert.equal((result.error as Error).message, "proxy.batch.interrupted");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("a completed stream missing one row is rejected as interrupted", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => streamResponse([
      JSON.stringify({ id: "a", result: { ok: true } }),
      JSON.stringify({ done: true }),
    ])) as typeof fetch;
    try {
      const result = await runProxyBatchCheck({
        ids: ["a", "b"],
        signal: new AbortController().signal,
        onProgress: () => undefined,
        refresh: async () => undefined,
        t,
      });
      assert.equal(result.outcome, "error");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("a done line carrying an error surfaces that error", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => streamResponse([
      JSON.stringify({ done: true, error: "server exploded" }),
    ])) as typeof fetch;
    try {
      const result = await runProxyBatchCheck({
        ids: ["a"],
        signal: new AbortController().signal,
        onProgress: () => undefined,
        refresh: async () => undefined,
        t,
      });
      assert.equal(result.outcome, "error");
      if (result.outcome === "error") assert.equal((result.error as Error).message, "server exploded");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("aborting mid-stream returns a cancelled summary with the completed count", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    const controller = new AbortController();
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          init?.signal?.addEventListener("abort", () => {
            streamController.error(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
          }, { once: true });
          streamController.enqueue(encoder.encode(`${JSON.stringify({ started: 1 })}\n`));
          streamController.enqueue(encoder.encode(`${JSON.stringify({ id: "a", result: { ok: true } })}\n`));
          setImmediate(() => controller.abort());
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    try {
      const result = await runProxyBatchCheck({
        ids: ["a", "b"],
        signal: controller.signal,
        onProgress: () => undefined,
        refresh: async () => undefined,
        t,
      });
      assert.deepEqual(result, { outcome: "cancelled", completed: 1, total: 2 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
