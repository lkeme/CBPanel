import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";

import { byTag, byText, click, edit, find, findAll, press, settle } from "./testing/reactDom";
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

/** The whole app, against an API that only knows an empty panel with an installed core. */
async function startApp() {
  const answers: Record<string, unknown> = { "/api/binary": { installed: true }, "/api/state": state };
  globalThis.fetch = async (input) => {
    const answer = answers[new URL(String(input)).pathname];
    return new Response(JSON.stringify(answer ?? { error: "not in this test" }), { status: answer ? 200 : 404 });
  };
  // Vite's `import.meta.env` does not exist here, and the web shell deletes these globals from `window`
  // itself, so they sit one level up.
  Object.assign(Object.getPrototypeOf(window), { __CBPANEL_API_BASE_URL__: "http://127.0.0.1", __CBPANEL_API_TOKEN__: "test" });
  const container = document.createElement("div");
  container.setAttribute("id", "root");
  document.body.appendChild(container);
  await act(async () => { await import("./main"); });
  await until(() => findAll((element) => element.className === "sidebar-create").length === 1);
}

/** The editor and the dialogs are separate chunks, so how long they take depends on the machine. */
async function until(condition: () => boolean) {
  for (let index = 0; index < 1000 && !condition(); index += 1) await settle();
  assert.ok(condition());
}

const editorOpen = () => findAll((element) => element.className.includes("drawer-editor-shell")).length === 1;
const dialogTitles = () => findAll((element) => element.getAttribute("id") === "confirm-dialog-title").map((element) => element.textContent);
const nameInput = () => findAll(byTag("input"), find((element) => element.className.includes("drawer-editor-shell")))[0]!;
const notesInput = () => findAll(byTag("textarea"))[0]!;

async function openNew() {
  await click(find((element) => element.className === "sidebar-create"));
  await until(editorOpen);
}

test("a new environment that was filled in is never dropped without asking", async () => {
  await startApp();

  // Untouched: closes at once, as before.
  await openNew();
  await press(document.body, "Escape");
  await settle();
  assert.ok(!editorOpen());
  assert.deepEqual(dialogTitles(), []);

  await openNew();
  await edit(notesInput(), "typed notes");
  const ways: Array<[string, () => Promise<unknown>]> = [
    ["Escape", () => press(document.body, "Escape")],
    ["the scrim", () => click(find((element) => element.className === "drawer-scrim"))],
    ["the cancel button", () => click(find(byText("button", t("actions.cancel"))))],
  ];
  for (const [way, close] of ways) {
    await close();
    await until(() => dialogTitles().length > 0);
    assert.deepEqual(dialogTitles(), [t("confirm.discardNewProfileTitle")], way);
    assert.ok(editorOpen(), way);
    // Escape answers the question, not the drawer underneath.
    await press(document.body, "Escape");
    await settle();
    assert.deepEqual(dialogTitles(), [], way);
    assert.ok(editorOpen(), way);
    assert.equal(notesInput().value, "typed notes", way);
  }

  // Settings can be opened over it (tray menu); closing them returns to the environment. The click leaves
  // focus alone, because focusing this button opens a tooltip and that needs a layout.
  await click(find((element) => byTag("button")(element) && [element.getAttribute("aria-label"), element.textContent].includes(t("nav.settings"))), { safari: true });
  await until(() => !editorOpen());
  await press(document.body, "Escape");
  await until(editorOpen);
  assert.deepEqual(dialogTitles(), []);
  assert.equal(notesInput().value, "typed notes");

  await press(document.body, "Escape");
  await until(() => dialogTitles().length > 0);
  await click(find(byText("button", t("confirm.discardNewProfileConfirm"))));
  await settle();
  assert.ok(!editorOpen());
  await openNew();
  assert.equal(notesInput().value, "");
  assert.equal(nameInput().value, t("form.defaultProfileName"));
});
