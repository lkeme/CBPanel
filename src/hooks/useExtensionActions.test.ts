import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionEntity } from "../shared/entities";
import {
  extensionRefreshFailureTranslationKey,
  runExtensionMutationWithRefresh,
  useExtensionActions,
} from "./useExtensionActions";

test("refresh warning copy stays truthful for success, failure reconciliation, and background work", () => {
  assert.equal(
    extensionRefreshFailureTranslationKey("mutation-succeeded"),
    "toast.extensionMutationRefreshFailed",
  );
  assert.equal(
    extensionRefreshFailureTranslationKey("mutation-failed"),
    "toast.extensionFailureRefreshFailed",
  );
  assert.equal(
    extensionRefreshFailureTranslationKey("background"),
    "toast.extensionStateRefreshFailed",
  );
});

test("a successful extension mutation stays successful when the state refresh fails", async () => {
  const refreshError = new Error("state refresh failed");
  const events: string[] = [];

  const outcome = await runExtensionMutationWithRefresh({
    mutate: async () => {
      events.push("mutation");
      return "committed";
    },
    onMutationFailure: () => events.push("mutation-failure"),
    onMutationSuccess: (value) => events.push(`mutation-success:${value}`),
    onRefreshFailure: (error, context) => events.push(`refresh-failure:${context}:${(error as Error).message}`),
    refresh: async () => {
      events.push("refresh");
      throw refreshError;
    },
  });

  assert.equal(outcome.status, "success");
  assert.equal(outcome.value, "committed");
  assert.equal(outcome.refreshError, refreshError);
  assert.deepEqual(events, [
    "mutation",
    "mutation-success:committed",
    "refresh",
    "refresh-failure:mutation-succeeded:state refresh failed",
  ]);
});

test("a mutation failure remains primary when its reconciliation refresh also fails", async () => {
  const mutationError = new Error("mutation rejected");
  const refreshError = new Error("state refresh failed");
  const events: string[] = [];

  const outcome = await runExtensionMutationWithRefresh({
    mutate: async () => {
      events.push("mutation");
      throw mutationError;
    },
    onMutationFailure: (error) => events.push(`mutation-failure:${(error as Error).message}`),
    onMutationSuccess: () => events.push("mutation-success"),
    onRefreshFailure: (error, context) => events.push(`refresh-failure:${context}:${(error as Error).message}`),
    refresh: async () => {
      events.push("refresh");
      throw refreshError;
    },
    refreshAfterMutationFailure: true,
  });

  assert.equal(outcome.status, "failure");
  assert.equal(outcome.error, mutationError);
  assert.equal(outcome.refreshError, refreshError);
  assert.deepEqual(events, [
    "mutation",
    "mutation-failure:mutation rejected",
    "refresh",
    "refresh-failure:mutation-failed:state refresh failed",
  ]);
});

type ConfirmDialog = {
  title: string;
  choice?: { options: Array<{ value: string }> };
  onConfirm: (result: { choice?: string }) => Promise<void>;
};

/** The hook holds no React state, so its actions can be driven directly against a stubbed API. */
function actionsHarness(respond: (url: string, body: Record<string, unknown>) => { status: number; body: unknown }) {
  const runtime = globalThis as { window?: unknown; fetch: typeof fetch };
  const previous = { window: runtime.window, fetch: runtime.fetch };
  runtime.window = { __CBPANEL_API_TOKEN__: "test-token", __CBPANEL_API_BASE_URL__: "http://127.0.0.1" };
  runtime.fetch = (async (url: string, init?: RequestInit) => {
    const response = respond(url, init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {});
    return new Response(JSON.stringify(response.body), { status: response.status });
  }) as typeof fetch;
  const dialogs: Array<ConfirmDialog | null> = [];
  const toasts: string[] = [];
  const actions = useExtensionActions({
    draft: null,
    draftIsNew: false,
    loadState: async () => undefined,
    referenceEnvironmentIds: () => [],
    selectedProfiles: [],
    setBusy: () => undefined,
    setConfirmDialog: (next) => { dialogs.push(next as unknown as ConfirmDialog | null); },
    setExtensionImport: () => undefined,
    setExtensionReference: () => undefined,
    t: (key) => key,
    toast: (_kind, text) => { toasts.push(text); },
  });
  return {
    actions,
    dialogs,
    toasts,
    restore: () => {
      runtime.window = previous.window;
      runtime.fetch = previous.fetch;
    },
  };
}

test("the import conflict dialog offers no overwrite for a verified store extension", async () => {
  const extension = { id: "extension-1", name: "Store", version: "1.0.0" } as ExtensionEntity;
  const verified = { ...extension, provenance: { verification: { level: "cws-publisher-verified" } } } as ExtensionEntity;
  for (const [candidate, expected] of [
    [extension, ["reuse", "overwrite", "create"]],
    [verified, ["reuse", "create"]],
  ] as const) {
    const harness = actionsHarness(() => ({
      status: 409,
      body: { error: "conflict", code: "EXTENSION_IMPORT_CONFLICT", candidates: [candidate] },
    }));
    try {
      await harness.actions.importExtensionDirectoryPath("/tmp/extension");
      assert.deepEqual(harness.dialogs[0]?.choice?.options.map((option) => option.value), expected);
    } finally {
      harness.restore();
    }
  }
});

test("a reinstall that would add permissions asks for approval and applies it as an update", async () => {
  const extension = { id: "extension-1", name: "Folder", version: "1.0.0" } as ExtensionEntity;
  const approvals: unknown[] = [];
  const harness = actionsHarness((url, body) => {
    if (url.endsWith("/reinstall")) {
      return { status: 409, body: { error: "permissions", code: "EXTENSION_UPDATE_PERMISSIONS", permissions: ["debugger"] } };
    }
    approvals.push(body.approveAddedPermissions);
    return { status: 200, body: { ...extension, version: "2.0.0" } };
  });
  try {
    await harness.actions.reinstallExtension(extension);
    await harness.dialogs[0]?.onConfirm({});
    assert.equal(harness.dialogs[1]?.title, "extension.updatePermissions.title");
    await harness.dialogs[1]?.onConfirm({});
    assert.deepEqual(approvals, [["debugger"]]);
    assert.deepEqual(harness.toasts, ["extension.update.localUpdated"]);
  } finally {
    harness.restore();
  }
});
