import assert from "node:assert/strict";
import test from "node:test";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";

import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import type { DesktopCloseBehavior } from "../shared/settings";
import { planDesktopExit, useDesktopCloseActions } from "./useDesktopCloseActions";

test("closing asks while sessions run, then follows the saved behaviour", () => {
  const plan = (patch: Partial<Parameters<typeof planDesktopExit>[0]>) => planDesktopExit({
    action: "close", closeBehavior: "ask", runtimeFailed: false, sessionsActive: false, ...patch,
  });
  for (const closeBehavior of ["ask", "tray", "quit"] as const) {
    assert.equal(plan({ closeBehavior, sessionsActive: true }), "confirm-running");
    assert.equal(plan({ closeBehavior, action: "quit", sessionsActive: true }), "confirm-running");
    assert.equal(plan({ closeBehavior, action: "quit" }), "quit");
    assert.equal(plan({ closeBehavior, runtimeFailed: true }), "quit");
  }
  assert.equal(plan({}), "choose");
  assert.equal(plan({ closeBehavior: "tray" }), "hide");
  assert.equal(plan({ closeBehavior: "quit" }), "quit");
});

type Input = { closeBehavior: DesktopCloseBehavior; enabled: boolean; sessionsActive: boolean; unsaved?: boolean };

/** Mounts the hook in a component that renders nothing, which React accepts with this much of a DOM. */
async function withMountedHook(
  run: (context: {
    commands: string[];
    dialogs: ConfirmDialogState[];
    render: (input: Input) => Promise<() => void>;
    settle: () => Promise<void>;
  }) => Promise<void>,
  options: { saveCloseBehavior?: (behavior: DesktopCloseBehavior) => Promise<void> } = {},
): Promise<void> {
  const target = { addEventListener() {}, removeEventListener() {} };
  const document = { ...target, nodeType: 9, nodeName: "#document" };
  const container = { ...target, nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, textContent: "" };
  const window = { ...target, document, crypto: globalThis.crypto, HTMLIFrameElement: class {} };
  const saved = ["window", "document"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  const commands: string[] = [];
  const dialogs: ConfirmDialogState[] = [];
  mockIPC((command, args) => {
    const ready = (args as { ready?: boolean } | undefined)?.ready;
    commands.push(ready === undefined ? command : `${command}:${ready}`);
  }, { shouldMockEvents: true });
  const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container as unknown as Element);
  let closeDesktopWindow = () => {};
  function Probe({ unsaved = false, ...input }: Input) {
    ({ closeDesktopWindow } = useDesktopCloseActions({
      ...input,
      confirmDraftDiscard: (proceed) => dialogs.push({ title: "discard", body: "", confirmLabel: "", onConfirm: async () => proceed() }),
      hasUnsavedDraft: () => unsaved,
      openSettings: () => commands.push("open-settings"),
      runtimeFailed: false,
      saveCloseBehavior: options.saveCloseBehavior ?? (async (behavior) => { commands.push(`save:${behavior}`); }),
      setConfirmDialog: (dialog) => dialogs.push(dialog),
      settingsSaved: async () => {},
      t: (key) => key,
    }));
    return null;
  }
  try {
    await run({
      commands,
      dialogs,
      settle,
      render: async (input) => {
        root.render(React.createElement(Probe, input));
        await settle();
        return () => closeDesktopWindow();
      },
    });
  } finally {
    root.unmount();
    await settle();
    clearMocks();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

test("a tray Quit and a native close see the sessions of the latest render", async () => withMountedHook(async ({ commands, dialogs, render, settle }) => {
  // The order of a real start: the shell is known before any state is loaded.
  await render({ enabled: false, closeBehavior: "ask", sessionsActive: false });
  await render({ enabled: true, closeBehavior: "ask", sessionsActive: false });
  assert.deepEqual(commands, ["cbpanel_close_listener_ready:true"]);
  await render({ enabled: true, closeBehavior: "tray", sessionsActive: true });
  assert.equal(commands.length, 1, "later renders keep the same listener");
  commands.length = 0;

  for (const action of ["quit", "close"]) {
    await emit("cbpanel-tray-action", { action });
    await settle();
    assert.equal(dialogs.at(-1)?.title, "tray.closeRunningTitle", action);
    assert.deepEqual(commands.splice(0), ["cbpanel_close_request_received", "cbpanel_window_show"]);
  }
  assert.equal(dialogs.length, 2);

  await render({ enabled: true, closeBehavior: "tray", sessionsActive: false });
  await emit("cbpanel-tray-action", { action: "close" });
  await settle();
  assert.deepEqual(commands.splice(0), ["cbpanel_close_request_received", "cbpanel_window_hide_to_tray"]);
  await emit("cbpanel-tray-action", { action: "settings" });
  await settle();
  assert.deepEqual(commands.splice(0), ["open-settings"]);

  await render({ enabled: false, closeBehavior: "tray", sessionsActive: false });
  assert.deepEqual(commands, ["cbpanel_close_listener_ready:false"]);
}));

test("choosing to quit still quits when the setting cannot be saved", async () => withMountedHook(async ({ commands, dialogs, render }) => {
  const closeDesktopWindow = await render({ enabled: true, closeBehavior: "ask", sessionsActive: false });
  closeDesktopWindow();
  assert.equal(dialogs.at(-1)?.title, "tray.closeChoiceTitle");
  await dialogs.at(-1)?.onConfirm({ choice: "quit" });
  assert.equal(commands.at(-1), "cbpanel_app_quit");
}, { saveCloseBehavior: () => new Promise(() => {}) }));

test("every way to quit asks before an unsaved new environment is lost, hiding does not", async () => withMountedHook(async ({ commands, dialogs, render, settle }) => {
  const ways: Array<[Input, "close" | "quit", (() => Promise<void> | undefined) | undefined]> = [
    [{ enabled: true, closeBehavior: "quit", sessionsActive: false }, "close", undefined],
    [{ enabled: true, closeBehavior: "tray", sessionsActive: false }, "quit", undefined],
    [{ enabled: true, closeBehavior: "ask", sessionsActive: false }, "close", () => dialogs.at(-1)?.onConfirm({ choice: "quit" })],
    [{ enabled: true, closeBehavior: "tray", sessionsActive: true }, "close", () => dialogs.at(-1)?.onDanger?.({})],
  ];
  for (const [index, [input, action, answer]] of ways.entries()) {
    await render({ ...input, unsaved: true });
    await emit("cbpanel-tray-action", { action });
    await settle();
    await answer?.();
    assert.equal(dialogs.at(-1)?.title, "discard", `way ${index}`);
    assert.ok(!commands.includes("cbpanel_app_quit"), `way ${index}`);
    // The question must not stay unseen in a minimized window.
    assert.equal(commands.at(-1), "cbpanel_window_show");
    await dialogs.at(-1)?.onConfirm({});
    assert.equal(commands.splice(0).at(-1), "cbpanel_app_quit", `way ${index}`);
  }

  dialogs.length = 0;
  await render({ enabled: true, closeBehavior: "tray", sessionsActive: false, unsaved: true });
  await emit("cbpanel-tray-action", { action: "close" });
  await settle();
  assert.deepEqual(dialogs, []);
  assert.equal(commands.at(-1), "cbpanel_window_hide_to_tray");
}));
