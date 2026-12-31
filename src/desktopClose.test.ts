import assert from "node:assert/strict";
import test, { after } from "node:test";
import { act } from "react";
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";

import { byTag, byText, click, edit, find, findAll, settle, type TestElement } from "./testing/reactDom";
import { translate, type TranslationKey } from "./i18n";
import type { PanelState } from "./shared/profile";
import { DEFAULT_APP_SETTINGS, mergeSettings } from "./shared/settings";

const t = (key: TranslationKey, params?: Record<string, string | number>) => translate("zh-CN", key, params);

const state = {
  meta: { dataDir: "/data", profileCount: 0 },
  profiles: [],
  sessions: [],
  settings: mergeSettings(DEFAULT_APP_SETTINGS, { appearance: { language: "zh-CN" } }),
  storage: { databasePath: "/data/cbpanel.sqlite", kind: "sqlite", portable: false },
} as PanelState;

const PACKAGE_OPERATION = { id: "one", type: "import", phase: "copying", message: "", current: 1, total: 2 };
const commands: string[] = [];
let operationStatus = "running";
// The app polls a running operation for ever, which would keep a failed test from ending.
after(() => { operationStatus = "succeeded"; });

/** The whole app in its desktop shell, against an API that knows an empty panel and one running import. */
async function startApp() {
  const operation = () => ({ ...PACKAGE_OPERATION, status: operationStatus });
  const answers: Record<string, () => unknown> = {
    "/api/binary": () => ({ installed: true }),
    "/api/desktop/runtime": () => ({
      shell: "desktop", platform: "linux", chrome: "native", portable: false, versions: {},
      api: { host: "127.0.0.1", port: 1, tokenRequired: true }, sidecar: { status: "ready", detail: "" },
    }),
    "/api/environment-packages/import": () => ({ operationId: "one", operation: operation() }),
    "/api/environment-packages/operations/one": operation,
    "/api/state": () => state,
  };
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    // A server that stopped answering, as far as saving is concerned.
    if (path === "/api/settings" && init?.method === "PUT") return new Promise<Response>(() => {});
    const answer = answers[path]?.();
    return new Response(JSON.stringify(answer ?? { error: "not in this test" }), { status: answer ? 200 : 404 });
  };
  Object.assign(globalThis, { isTauri: true });
  Object.assign(window, { crypto: globalThis.crypto });
  mockIPC((command) => {
    commands.push(command);
    if (command === "cbpanel_select_environment_package_open_path") return "/tmp/one.cbpe";
    if (command !== "cbpanel_runtime_config") return undefined;
    return {
      shell: "desktop", platform: "linux", chrome: "native", portable: false, dataDir: "/data",
      apiBaseUrl: "http://127.0.0.1:1", apiToken: "test", sidecar: { status: "ready", detail: "" },
    };
  }, { shouldMockEvents: true });
  const container = document.createElement("div");
  container.setAttribute("id", "root");
  document.body.appendChild(container);
  await act(async () => { await import("./main"); });
  await until(() => findAll((element) => element.className === "sidebar-create").length === 1 && commands.includes("cbpanel_close_listener_ready"));
}

/** The dialogs are separate chunks, so how long they take depends on the machine. */
async function until(condition: () => boolean) {
  for (let index = 0; index < 1000 && !condition(); index += 1) await settle();
  assert.ok(condition());
}

const dialogTitles = () => findAll((element) => element.getAttribute("role") === "dialog" && element.className === "modal-layer")
  .map((layer) => find(byTag("h2"), find((element) => element.className.startsWith("modal-title-block"), layer)).textContent);
const byLabel = (label: string) => (element: TestElement) => byTag("button")(element) && element.getAttribute("aria-label") === label;
const requestExit = (action: "close" | "quit") => act(async () => { await emit("cbpanel-tray-action", { action }); });

test("the exit question stays on top of an import, survives its end and can be answered while a save hangs", async () => {
  await startApp();
  await click(find(byLabel(t("actions.import"))));
  await until(() => dialogTitles().length === 1);
  await click(find(byText("button", t("actions.import")), find((element) => element.className === "modal-layer")));
  await until(() => dialogTitles().at(-1) === t("environmentPackage.importProgressTitle"));

  await requestExit("close");
  await until(() => dialogTitles().includes(t("tray.closeChoiceTitle")));
  assert.equal(dialogTitles().at(-1), t("tray.closeChoiceTitle"));

  operationStatus = "succeeded";
  await until(() => !dialogTitles().includes(t("environmentPackage.importProgressTitle")));
  await until(() => dialogTitles().length === 1);
  assert.deepEqual(dialogTitles(), [t("tray.closeChoiceTitle")]);
  await click(find((element) => element.className.includes("modal-close-button")));
  assert.deepEqual(dialogTitles(), []);

  // Collapsing the sidebar saves a setting, which this server never confirms.
  await click(find(byLabel(t("actions.collapseSidebar"))), { safari: true });
  await requestExit("close");
  await until(() => dialogTitles().length === 1);
  const layer = find((element) => element.className === "modal-layer");
  const controls = findAll((element) => byTag("button")(element) || byTag("input")(element), layer);
  assert.ok(controls.length >= 4);
  assert.equal(controls.filter((element) => element.hasAttribute("disabled")).length, 0);
  await click(find((element) => element.className.includes("modal-close-button")));
});

test("quitting asks before an unsaved new environment is lost", async () => {
  await click(find((element) => element.className === "sidebar-create"));
  await until(() => findAll((element) => element.className.includes("drawer-editor-shell")).length === 1);
  await edit(findAll(byTag("textarea"))[0]!, "typed notes");

  await requestExit("quit");
  await until(() => dialogTitles().length === 1);
  assert.deepEqual(dialogTitles(), [t("confirm.discardNewProfileTitle")]);
  assert.ok(!commands.includes("cbpanel_app_quit"));
  await click(find(byText("button", t("confirm.discardNewProfileKeep"))));
  assert.equal(findAll(byTag("textarea"))[0]!.value, "typed notes");

  await requestExit("quit");
  await until(() => dialogTitles().length === 1);
  await click(find(byText("button", t("confirm.discardNewProfileConfirm"))));
  assert.ok(commands.includes("cbpanel_app_quit"));
});
