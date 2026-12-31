import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";

import { byTag, byText, click, doubleClick, find, findAll, press, settle } from "./testing/reactDom";
import { translate, type TranslationKey } from "./i18n";
import type { BrowserEnvironment, ProxyEntity } from "./shared/entities";
import { defaultProfile, type BrowserProfile, type PanelState } from "./shared/profile";
import { DEFAULT_APP_SETTINGS, mergeSettings } from "./shared/settings";

const t = (key: TranslationKey) => translate("zh-CN", key);

const proxy = (id: string, host: string) => ({
  id, name: id, scheme: "http", host, port: "8080", username: "", password: "", bypass: "", notes: "", status: "enabled",
  shareLink: "", preProxyId: "", ipStrategy: "auto", utlsFingerprint: "", createdAt: "", updatedAt: "",
}) as ProxyEntity;
const proxies = [proxy("P2", "10.0.0.9"), proxy("P1", "10.0.0.1")];

function boundProfile(id: string): BrowserProfile {
  const profile = defaultProfile({ id, name: `env-${id}` });
  return { ...profile, proxy: { ...profile.proxy, enabled: true, host: "10.0.0.1", port: "8080", raw: "", scheme: "http" } };
}
const profiles = [boundProfile("a"), boundProfile("b")];

const state = {
  meta: { dataDir: "/data", profileCount: 2 },
  environments: profiles.map((profile) => ({ id: profile.id, proxyId: "P1", extensionIds: [], runtimeProfile: profile }) as unknown as BrowserEnvironment),
  profiles,
  proxies,
  sessions: [],
  settings: mergeSettings(DEFAULT_APP_SETTINGS, { appearance: { language: "zh-CN" } }),
  storage: { databasePath: "/data/cbpanel.sqlite", kind: "sqlite", portable: false },
} as unknown as PanelState;

const writes: string[] = [];

/** The whole app, against an API that knows two environments bound to P1 and refuses to change anything. */
async function startApp() {
  const answers: Record<string, unknown> = { "/api/binary": { installed: true }, "/api/state": state };
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (init?.method && init.method !== "GET") writes.push(`${init.method} ${pathname}`);
    const answer = answers[pathname];
    return new Response(JSON.stringify(answer ?? { error: "not in this test" }), { status: answer ? 200 : 404 });
  };
  Object.assign(Object.getPrototypeOf(window), { __CBPANEL_API_BASE_URL__: "http://127.0.0.1", __CBPANEL_API_TOKEN__: "test" });
  const container = document.createElement("div");
  container.setAttribute("id", "root");
  document.body.appendChild(container);
  await act(async () => { await import("./main"); });
  await until(() => findAll((element) => element.className.includes("name-cell-button")).length === 2);
}

async function until(condition: () => boolean) {
  for (let index = 0; index < 1000 && !condition(); index += 1) await settle();
  assert.ok(condition());
}

const editors = () => findAll((element) => element.className.includes("drawer-editor-shell"));
const closeEditor = async () => { await press(document.body, "Escape"); await until(() => editors().length === 0); };

async function openProxyTab(id: string) {
  await doubleClick(find((element) => element.className.includes("name-cell-button") && element.textContent!.includes(`env-${id}`)));
  await until(() => editors().length === 1);
  await click(find((element) => byTag("button")(element) && element.textContent === t("nav.proxy"), editors()[0]));
}

const source = (label: TranslationKey) => find(byText("button", t(label)), editors()[0]);
const usesLibrary = () => source("form.proxyLibrary").getAttribute("aria-pressed") === "true";
const launch = () => click(find(byText("button", t("actions.launch")), find((element) => element.className.includes("drawer-actions"))));

test("a proxy source picked and then abandoned is gone whichever way the draft is replaced", async () => {
  await startApp();
  const replaceDraft: Array<[string, () => Promise<void>]> = [
    ["another row", async () => { await openProxyTab("b"); await closeEditor(); }],
    ["New, then cancel", async () => {
      await click(find((element) => element.className === "sidebar-create"));
      await until(() => editors().length === 1);
      await closeEditor();
    }],
  ];
  const picks: Array<[string, () => Promise<unknown>]> = [
    ["this environment only", () => click(source("form.proxyLocal"))],
    ["another library proxy", async () => {
      await click(find((element) => element.className === "select-menu-trigger" && element.textContent!.includes("P1"), editors()[0]));
      await click(find((element) => element.getAttribute("role") === "option" && element.textContent!.includes("P2"), editors()[0]));
    }],
  ];
  for (const [way, replace] of replaceDraft) {
    for (const [picked, pick] of picks) {
      await openProxyTab("a");
      assert.ok(usesLibrary());
      await pick();
      await closeEditor();
      await replace();

      writes.length = 0;
      await openProxyTab("a");
      assert.ok(usesLibrary(), `${picked}, ${way}`);
      await launch();
      await until(() => writes.length > 0);
      assert.deepEqual(writes, ["POST /api/environments/a/launch"], `${picked}, ${way}`);
      // The refused launch replaces the editor with the details of the environment.
      await until(() => editors().length === 0);
      await press(document.body, "Escape");
    }
  }
});
