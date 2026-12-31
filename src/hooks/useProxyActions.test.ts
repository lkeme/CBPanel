import assert from "node:assert/strict";
import test from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import type { TranslationKey } from "../i18n";
import type { BrowserEnvironment, ProxyEntity } from "../shared/entities";
import type { PanelState } from "../shared/profile";
import { runProxyBatchCheck, type ProxyBatchProgress, useProxyActions } from "./useProxyActions";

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

test("disabling a proxy in use names how many environments go direct and waits for the confirmation", async () => {
  await withBrowserGlobals(async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(init?.body));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const proxy = { id: "used", name: "Used", status: "enabled" } as ProxyEntity;
    const environments = [{ proxyId: "used" }, { proxyId: "used" }, { proxyId: "other" }] as BrowserEnvironment[];
    const dialogs: ConfirmDialogState[] = [];
    let actions!: ReturnType<typeof useProxyActions>;
    renderToStaticMarkup(createElement(() => {
      actions = useProxyActions({
        loadState: async () => undefined,
        setBusy: () => undefined,
        setConfirmDialog: (next) => { dialogs.push(next as ConfirmDialogState); },
        setProxyEditor: () => undefined,
        setProxyReference: () => undefined,
        state: { environments } as PanelState,
        t,
        toast: () => undefined,
      });
      return null;
    }));
    try {
      // The power button, then the status switch in the proxy editor.
      for (const disable of [
        () => actions.updateProxy(proxy, { status: "disabled" }),
        () => actions.saveProxyDraft("edit", { ...proxy, status: "disabled" }, proxy),
      ]) {
        requests.length = dialogs.length = 0;
        await disable();
        assert.deepEqual(requests, []);
        assert.equal(dialogs.length, 1);
        assert.equal(dialogs[0]?.body, "proxy.disable.body:count=2");
        await dialogs[0]?.onConfirm({});
        assert.equal(requests.length, 1);
        assert.equal(JSON.parse(requests[0]).status, "disabled");
        assert.equal(dialogs.at(-1), null);
      }

      requests.length = dialogs.length = 0;
      await actions.updateProxy({ ...proxy, id: "unused" }, { status: "disabled" });
      await actions.updateProxy({ ...proxy, status: "disabled" }, { status: "enabled" });
      assert.equal(await actions.saveProxyDraft("edit", { ...proxy, name: "Renamed" }, proxy), true);
      assert.equal(requests.length, 3);
      assert.deepEqual(dialogs, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("deleting a front proxy names the proxies and environments whose chain it breaks", async () => {
  await withBrowserGlobals(async () => {
    const environment = (proxyId: string | undefined, preProxyId: string, extra: object = {}) =>
      ({ proxyId, runtimeProfile: { proxy: { enabled: true, preProxyId } }, ...extra }) as BrowserEnvironment;
    const proxies = [
      { id: "front", preProxyId: "" }, { id: "bound", preProxyId: "" }, { id: "trash-bound", preProxyId: "" }, { id: "idle", preProxyId: "" },
      { id: "exit-a", preProxyId: "front" }, { id: "exit-b", preProxyId: "front" }, { id: "exit-c", preProxyId: "bound" },
      { id: "exit-d", preProxyId: "trash-bound" },
    ] as ProxyEntity[];
    const environments = [
      environment("exit-a", "front"),
      environment(undefined, "front"),
      environment("exit-a", "front", { deletedAt: "2026-12-01T00:00:00.000Z" }),
      { runtimeProfile: { proxy: { enabled: false, preProxyId: "front" } } } as BrowserEnvironment,
      environment("bound", ""),
    ];
    const trash = [{ environment: environment("trash-bound", ""), deletedAt: "" }];
    const dialogs: ConfirmDialogState[] = [];
    const references: string[] = [];
    let actions!: ReturnType<typeof useProxyActions>;
    renderToStaticMarkup(createElement(() => {
      actions = useProxyActions({
        loadState: async () => undefined,
        setBusy: () => undefined,
        setConfirmDialog: (next) => { dialogs.push(next as ConfirmDialogState); },
        setProxyEditor: () => undefined,
        setProxyReference: (next) => { references.push((next as { proxy: ProxyEntity }).proxy.id); },
        state: { environments, proxies, trash } as unknown as PanelState,
        t,
        toast: () => undefined,
      });
      return null;
    }));
    const body = () => String(dialogs.at(-1)?.body);
    actions.requestProxyDelete(proxies[0]);
    assert.equal(body(), "proxy.delete.body proxy.delete.brokenChains:proxies=2,environments=2");
    actions.requestProxyDelete(proxies[3]);
    assert.equal(body(), "proxy.delete.body");

    actions.requestProxyDelete(proxies[1]);
    assert.deepEqual(references, ["bound"]);
    assert.equal(actions.brokenChainText(["bound"]), "proxy.delete.brokenChains:proxies=1,environments=0");

    // "exit-b" goes too, and the bound proxies stay, so none of those three chains is broken by the deletion.
    actions.requestBatchProxyDelete(["front", "exit-b", "bound", "trash-bound"]);
    assert.equal(body(), "proxy.batch.deleteBody proxy.delete.brokenChains:proxies=1,environments=2");
    actions.requestBatchProxyDelete(["idle", "bound", "trash-bound"]);
    assert.equal(body(), "proxy.batch.deleteBody");

    // Giving a front proxy one of its own blocks the same chains, so it asks first as well.
    assert.equal(await actions.saveProxyDraft("edit", { preProxyId: "idle" }, proxies[0]), false);
    assert.equal(dialogs.at(-1)?.title, "proxy.edit.blockedChainsTitle:name=undefined");
    assert.equal(body(), "proxy.edit.blockedChains:proxies=2,environments=2");
  });
});
