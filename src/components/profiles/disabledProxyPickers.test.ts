import assert from "node:assert/strict";
import test from "node:test";
import React from "react";

import { byText, click, find, findAll, mount } from "../../testing/reactDom";
import { translate, type TranslationKey } from "../../i18n";
import type { BrowserEnvironment, ProxyEntity } from "../../shared/entities";
import { type BrowserProfile, defaultProfile } from "../../shared/profile";
import { ProxyReferenceDialog } from "../registry/RegistryDialogs";
import { TooltipProvider } from "../ui/tooltip";
import { ProfileEditorProxyTab } from "./ProfileEditorProxyTab";
import { PreProxyField } from "./XrayProxyFields";

const t = (key: TranslationKey, params?: Record<string, string | number>) => translate("zh-CN", key, params);

function proxy(id: string, status: ProxyEntity["status"] = "enabled"): ProxyEntity {
  return {
    id, name: id, scheme: "http", host: `${id}.example.test`, port: "8080", username: "", password: "", bypass: "", notes: "", status,
    shareLink: "", preProxyId: "", ipStrategy: "auto", utlsFingerprint: "", createdAt: "", updatedAt: "",
  };
}

const off = proxy("off", "disabled");
const used = proxy("used");
const spare = proxy("spare");
const triggers = () => findAll((element) => element.className === "select-menu-trigger");
const options = () => findAll((element) => element.getAttribute("role") === "option").map((element) => element.textContent ?? "");

test("a disabled proxy is no target when references are replaced", async () => {
  const replaced: string[] = [];
  const dialog = (type: "replace" | "delete", proxies: ProxyEntity[]) => React.createElement(ProxyReferenceDialog, {
    brokenChainText: "broken chains",
    busy: "",
    close: () => undefined,
    deleteProxy: async () => undefined,
    proxies,
    proxy: used,
    referenceCount: 2,
    replaceAndDelete: async (_proxy, targetId) => { replaced.push(targetId); },
    replaceReferences: async (_proxy, targetId) => { replaced.push(targetId); },
    showProfiles: () => undefined,
    t,
    type,
    unbindAndDelete: async () => undefined,
    unbindReferences: async () => undefined,
  });
  for (const type of ["replace", "delete"] as const) {
    await mount(React.createElement(TooltipProvider, null, dialog(type, [off, used, spare])));
    assert.equal(findAll((element) => element.textContent === "broken chains").length > 0, type === "delete");
    await click(triggers()[0]);
    assert.equal(options().length, 1);
    assert.match(options()[0], /^spare/);
    await click(find(byText("button", t(type === "replace" ? "actions.replaceReferences" : "proxy.references.replaceAndDelete"))));
  }
  assert.deepEqual(replaced, ["spare", "spare"]);

  await mount(React.createElement(TooltipProvider, null, dialog("delete", [off, used])));
  assert.equal(findAll(byText("button", t("proxy.references.replaceAndDelete"))).length, 0);
  assert.equal(findAll(byText("button", t("proxy.references.unbindAndDelete"))).length, 1);
});

async function mountTab(draft: BrowserProfile, boundId?: string) {
  const picked: string[] = [];
  const drafts: BrowserProfile[] = [];
  const ignore = () => undefined;
  await mount(React.createElement(TooltipProvider, null, React.createElement(ProfileEditorProxyTab, {
    busy: "",
    checkProxy: async () => undefined,
    copyManagedProxyToLocal: ignore,
    draft,
    environments: boundId ? [{ id: draft.id, proxyId: boundId } as BrowserEnvironment] : [],
    localProxyDraftIds: new Set<string>(),
    locale: "zh-CN",
    proxies: [off, proxy("off-too", "disabled"), spare],
    proxyCheck: "",
    proxyLibraryDraftIds: {},
    proxyUrlInput: null,
    resolveProxyGeoip: async () => undefined,
    saveDraftProxyToLibrary: async () => undefined,
    setDraft: (next) => drafts.push(next),
    setDraftProxyLibraryId: (_draftId, proxyId) => picked.push(proxyId),
    setDraftProxyLocal: ignore,
    setProxyUrlInput: ignore,
    t,
  })));
  return { drafts, picked };
}

test("the environment editor does not offer a disabled proxy, and marks one that is already bound", async () => {
  const draft = defaultProfile({ proxy: { ...defaultProfile().proxy, enabled: true } });
  const fresh = await mountTab(draft);
  await click(find(byText("button", t("form.proxyLibrary"))));
  assert.deepEqual(fresh.picked, ["spare"]);

  const bound = await mountTab(draft, "off");
  assert.match(triggers()[0].textContent ?? "", /off \(已停用\)/);
  await click(triggers()[0]);
  assert.equal(options().length, 2);
  assert.equal(options().some((label) => label.includes("off-too")), false);
  await click(findAll((element) => element.getAttribute("role") === "option")[0]);
  assert.deepEqual(bound.drafts, [], "picking it again does not show it as an active proxy");
});

test("a front proxy that is gone is named as removed and can be cleared", async () => {
  let value = "gone";
  await mount(React.createElement(TooltipProvider, null, React.createElement(PreProxyField, {
    onChange: (next) => { value = next; }, proxies: [spare], t, value,
  })));
  assert.ok(triggers()[0].textContent?.includes(t("form.preProxyMissing")));
  await click(triggers()[0]);
  await click(findAll((element) => element.getAttribute("role") === "option")[0]);
  assert.equal(value, "");
});

test("a proxy with a front proxy of its own is not offered as a front proxy, and one already chosen is marked", async () => {
  const chained = { ...proxy("chained"), preProxyId: "spare" };
  const field = (value: string) => React.createElement(TooltipProvider, null, React.createElement(PreProxyField, {
    onChange: () => undefined, proxies: [spare, chained], t, value,
  }));
  await mount(field(""));
  await click(triggers()[0]);
  assert.equal(options().length, 2);
  assert.equal(options().some((label) => label.includes("chained")), false);

  await mount(field("chained"));
  assert.ok(triggers()[0].textContent?.includes("chained"));
  assert.ok(triggers()[0].textContent?.includes(t("form.preProxyChained")));
});
