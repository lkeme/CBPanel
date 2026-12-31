import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultProfile,
  type BrowserProfile,
  type PanelState,
  type ProfilePreflightReport,
  type SessionSummary,
} from "../shared/profile";
import { type ProxyUrlInput, proxyUrlKey } from "../components/profiles/proxyEditorState";
import { DEFAULT_APP_SETTINGS } from "../shared/settings";
import { useProfileLifecycleActions } from "./useProfileLifecycleActions";

const PROFILE_ID = "profile-stop-test";
const STARTED_AT = "2026-08-26T08:00:00.000Z";

test("concurrent Stop clicks share one profile-local request", async () => {
  await withBrowserGlobals(async () => {
    let fetchCalls = 0;
    let resolveResponse: (() => void) | undefined;
    globalThis.fetch = ((_input, init) => {
      fetchCalls += 1;
      return new Promise<Response>((resolve, reject) => {
        resolveResponse = () => resolve(jsonResponse(session("stopped")));
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;
    const pending: boolean[] = [];
    const toasts: string[] = [];
    const stopRequestsRef = { current: new Map() };
    const actions = createActions({
      markStopPending: (_id, value) => pending.push(value),
      stopRequestsRef,
      toast: (_kind, text) => toasts.push(text),
    });

    const first = actions.stopProfile(PROFILE_ID);
    assert.equal(stopRequestsRef.current.size, 1);
    const duplicate = actions.stopProfile(PROFILE_ID);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetchCalls, 1);
    assert.equal(stopRequestsRef.current.size, 1);
    resolveResponse?.();
    await Promise.all([first, duplicate]);

    assert.equal(fetchCalls, 1);
    assert.deepEqual(pending, [true, false]);
    assert.deepEqual(toasts, ["toast.stopped"]);
    assert.equal(stopRequestsRef.current.size, 0);
  });
});

test("a failed Stop keeps its guard through bounded authoritative reconciliation", async () => {
  await withBrowserGlobals(async () => {
    globalThis.fetch = (async () => {
      throw new Error("stop transport failed");
    }) as typeof fetch;
    const pending: boolean[] = [];
    const stopRequestsRef = { current: new Map() };
    let reconcileCalls = 0;
    let guardedDuringReconcile = false;
    const actions = createActions({
      loadState: async (signal) => {
        reconcileCalls += 1;
        assert.equal(signal?.aborted, false);
        guardedDuringReconcile = stopRequestsRef.current.has(PROFILE_ID)
          && pending.at(-1) === true;
      },
      markStopPending: (_id, value) => pending.push(value),
      stopRequestsRef,
    });

    await actions.stopProfile(PROFILE_ID);

    assert.equal(reconcileCalls, 1);
    assert.equal(guardedDuringReconcile, true);
    assert.deepEqual(pending, [true, false]);
    assert.equal(stopRequestsRef.current.size, 0);
  });
});

test("Stop forwards the pending launch identity so an overtaken server route cannot start later", async () => {
  await withBrowserGlobals(async () => {
    let launchRequestId = "";
    let stopRequestId = "";
    globalThis.fetch = ((_input, init) => {
      const pathname = new URL(String(_input)).pathname;
      const body = JSON.parse(String(init?.body)) as { launchRequestId?: string };
      if (pathname.endsWith("/launch")) {
        launchRequestId = body.launchRequestId ?? "";
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (pathname.endsWith("/stop")) {
        stopRequestId = body.launchRequestId ?? "";
        return Promise.resolve(jsonResponse(session("stopped")));
      }
      throw new Error(`Unexpected request ${pathname}`);
    }) as typeof fetch;
    const profile = defaultProfile({ id: PROFILE_ID, name: "Stop Route Race" });
    const actions = createActions({
      stateRef: { current: panelStateFor(profile) },
    });

    const launching = actions.launchProfile(PROFILE_ID);
    assert.match(launchRequestId, /^launch-/);
    const stopping = actions.stopProfile(PROFILE_ID);
    await Promise.all([launching, stopping]);

    assert.equal(stopRequestId, launchRequestId);
  });
});

test("a failed tokened Stop retains the exact cancellation identity and Stop affordance for retry", async () => {
  await withBrowserGlobals(async () => {
    let failStop = true;
    globalThis.fetch = ((_input, init) => {
      const pathname = new URL(String(_input)).pathname;
      if (pathname.endsWith("/launch")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (pathname.endsWith("/stop")) {
        return failStop
          ? Promise.reject(new Error("stop transport failed"))
          : Promise.resolve(jsonResponse(session("stopped")));
      }
      throw new Error(`Unexpected request ${pathname}`);
    }) as typeof fetch;
    const profile = defaultProfile({ id: PROFILE_ID, name: "Stop Retry Race" });
    const launchRequestsRef: LifecycleOptions["launchRequestsRef"] = { current: new Map() };
    const launchPending: boolean[] = [];
    const actions = createActions({
      launchRequestsRef,
      loadState: async () => undefined,
      markLaunchPending: (_id, value) => launchPending.push(value),
      stateRef: { current: panelStateFor(profile) },
    });

    const launching = actions.launchProfile(PROFILE_ID);
    const request = launchRequestsRef.current.get(PROFILE_ID);
    assert.ok(request);
    await actions.stopProfile(PROFILE_ID);

    assert.equal(launchRequestsRef.current.get(PROFILE_ID), request);
    assert.equal(request.cancellationPending, true);
    assert.equal(request.controller.signal.aborted, true);
    assert.deepEqual(launchPending, [true]);

    failStop = false;
    await actions.stopProfile(PROFILE_ID);
    await launching;

    assert.equal(launchRequestsRef.current.size, 0);
    assert.deepEqual(launchPending, [true, false]);
  });
});

test("a launch from the table leaves unsaved edits alone, a launch from the editor saves them", async () => {
  await withBrowserGlobals(async () => {
    const requests = captureRequests();
    const editor = editorFor({ notes: "typed" });

    await editor.actions.launchProfile(PROFILE_ID);
    assert.deepEqual(requests.map((request) => request.route), [`POST /api/environments/${PROFILE_ID}/launch`]);
    assert.equal(editor.draftRef.current?.notes, "typed");

    requests.length = 0;
    await editor.actions.launchDraft();
    assert.deepEqual(requests.map((request) => request.route), [
      `PUT /api/environments/${PROFILE_ID}`,
      `POST /api/environments/${PROFILE_ID}/launch`,
    ]);
    assert.equal(requests[0].body.notes, "typed");
  });
});

test("the editor does not write an unedited draft back", async () => {
  await withBrowserGlobals(async () => {
    const requests = captureRequests();
    const editor = editorFor();

    await editor.actions.launchDraft();
    await editor.actions.checkPreflight();

    assert.deepEqual(requests.map((request) => request.route), [
      `POST /api/environments/${PROFILE_ID}/launch`,
      `POST /api/environments/${PROFILE_ID}/preflight`,
    ]);
  });
});

test("an unreadable proxy URL stops Save and Launch before any request", async () => {
  await withBrowserGlobals(async () => {
    const requests = captureRequests();
    const toasts: string[] = [];
    const base = defaultProfile({ id: PROFILE_ID }).proxy;
    const editor = editorFor({ proxy: { ...base, enabled: true, host: "10.0.0.2", port: "8080" } }, {
      toast: (_kind, text) => toasts.push(text),
    });
    editor.proxyUrlInputRef.current = { key: proxyUrlKey(editor.draftRef.current!), text: "1.2.3.4:8080:user" };

    await assert.rejects(editor.actions.saveDraft());
    await editor.actions.launchDraft();

    assert.deepEqual(requests, []);
    assert.deepEqual(toasts, ["error.proxyUrlInvalid", "error.proxyUrlInvalid"]);
  });
});

test("a save uses the draft of the moment, not the one the action was created with", async () => {
  await withBrowserGlobals(async () => {
    const requests = captureRequests();
    const editor = editorFor();

    editor.draftRef.current = { ...editor.draftRef.current!, notes: "typed later" };
    await editor.actions.saveDraft();

    assert.equal(requests[0].body.notes, "typed later");
  });
});

test("a failed launch asks before it moves the selection", async () => {
  await withBrowserGlobals(async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "proxy down" }), { status: 502 })) as typeof fetch;
    const revealed: string[] = [];
    const moves: string[] = [];
    const editor = editorFor({}, {
      revealProfile: (id) => revealed.push(id),
      setDrawerMode: () => moves.push("drawer"),
      setSelectedId: () => moves.push("selection"),
    });

    await editor.actions.launchProfile(PROFILE_ID);

    assert.deepEqual(revealed, [PROFILE_ID]);
    assert.deepEqual(moves, []);
  });
});

test("refreshing a preflight report after an install does not save the draft or bring a dropped report back", async () => {
  await withBrowserGlobals(async () => {
    const requests = captureRequests();
    const updates: Array<(current: ProfilePreflightReport | null) => ProfilePreflightReport | null> = [];
    const editor = editorFor({ notes: "typed" }, {
      setPreflight: (next) => updates.push(next as (typeof updates)[number]),
    });

    await editor.actions.rerunPreflight(PROFILE_ID);

    assert.deepEqual(requests.map((request) => request.route), [`POST /api/environments/${PROFILE_ID}/preflight`]);
    assert.equal(updates.length, 1);
    assert.equal(updates[0](null), null);
    assert.equal(updates[0]({ profileId: PROFILE_ID } as ProfilePreflightReport)?.ok, true);
  });
});

test("a preflight report is not shown over edits made while it was running", async () => {
  await withBrowserGlobals(async () => {
    const shown: unknown[] = [];
    const editor = editorFor({}, { setPreflight: (next) => shown.push(next) });
    captureRequests(() => {
      editor.draftRef.current = { ...editor.draftRef.current!, notes: "typed meanwhile" };
    });

    await editor.actions.checkPreflight();

    assert.deepEqual(shown, []);
  });
});

test("saving a new group or tag reads the registry again, and nothing else does", async () => {
  await withBrowserGlobals(async () => {
    let reads = 0;
    captureRequests();
    const editor = editorFor({ group: "New" }, { loadState: async () => { reads += 1; } });
    editor.stateRef.current = { ...editor.stateRef.current!, groups: [], tags: [] };

    await editor.actions.saveDraft();
    assert.equal(reads, 1);

    editor.stateRef.current = { ...editor.stateRef.current!, groups: [{ id: "group-New" }] as PanelState["groups"] };
    await editor.actions.saveDraft();
    assert.equal(reads, 1);
  });
});

type CapturedRequest = { route: string; body: Partial<BrowserProfile> };

/** Answers the environment routes the way the server does and records what was asked. */
function captureRequests(beforeResponse?: () => void): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input, init) => {
    const { pathname } = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) as BrowserProfile & { launchRequestId?: string } : undefined;
    requests.push({ route: `${init?.method ?? "GET"} ${pathname}`, body: body ?? {} });
    beforeResponse?.();
    if (pathname.endsWith("/launch")) return jsonResponse({ ...session("running"), launchRequestId: body?.launchRequestId });
    if (pathname.endsWith("/preflight")) {
      return jsonResponse({ profileId: PROFILE_ID, ok: true, checks: [], summary: { pass: 1, warn: 0, fail: 0 } });
    }
    return jsonResponse({ id: PROFILE_ID, groupId: `group-${body?.group}`, tagIds: [], extensionIds: [], runtimeProfile: body });
  }) as typeof fetch;
  return requests;
}

/** The hook with an editor open on the stored profile, `edits` typed into its draft. */
function editorFor(edits: Partial<BrowserProfile> = {}, overrides: Partial<LifecycleOptions> = {}) {
  const stored = defaultProfile({ id: PROFILE_ID, name: "Editor Test" });
  const refs = {
    draftBaselineRef: { current: stored as BrowserProfile | null },
    draftRef: { current: { ...structuredClone(stored), ...edits } as BrowserProfile | null },
    proxyUrlInputRef: { current: null as ProxyUrlInput },
    stateRef: { current: panelStateFor(stored) as PanelState | null },
  };
  return { ...refs, actions: createActions({ ...refs, ...overrides }) };
}

type LifecycleOptions = Parameters<typeof useProfileLifecycleActions>[0];

function createActions(overrides: Partial<LifecycleOptions> = {}) {
  const ignore = () => undefined;
  const options: LifecycleOptions = {
    browserCoreMissing: false,
    draftBaselineRef: { current: null },
    draftIsNewRef: { current: false },
    draftProxyLibraryIds: {},
    draftRef: { current: null },
    launchRequestsRef: { current: new Map() },
    loadState: async () => undefined,
    localProxyDraftIds: new Set(),
    locale: "zh-CN",
    markLaunchPending: ignore,
    markStopPending: ignore,
    proxyUrlInputRef: { current: null },
    reportSettledLaunch: ignore,
    revealProfile: ignore,
    setBusy: ignore,
    setConfirmDialog: ignore,
    setDraftProxyLibraryIds: ignore,
    setDrawerMode: ignore,
    setLocalProxyDraftIds: ignore,
    setPreflight: ignore,
    setProxyCheck: ignore,
    setSelectedId: ignore,
    setSelectedIds: ignore,
    setState: ignore,
    setWorkbenchView: ignore,
    settleSavedDraft: ignore,
    stateRef: { current: null },
    stopRequestsRef: { current: new Map() },
    t: (key) => key,
    toast: ignore,
    ...overrides,
  };
  return useProfileLifecycleActions(options);
}

async function withBrowserGlobals(work: () => Promise<void>): Promise<void> {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __CBPANEL_API_BASE_URL__: "http://127.0.0.1:4173",
      __CBPANEL_API_TOKEN__: "test-token",
    },
  });
  try {
    await work();
  } finally {
    globalThis.fetch = originalFetch;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

function session(status: SessionSummary["status"]): SessionSummary {
  return { profileId: PROFILE_ID, status, startedAt: STARTED_AT };
}

function panelStateFor(profile: BrowserProfile): PanelState {
  return {
    meta: { dataDir: "test-data", profileCount: 1 },
    profiles: [profile],
    sessions: [],
    settings: DEFAULT_APP_SETTINGS,
    storage: {
      kind: "sqlite",
      portable: false,
    },
  };
}
