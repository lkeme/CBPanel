import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translate, type TranslationKey } from "../../i18n";
import { defaultProfile } from "../../shared/profile";
import { TooltipProvider } from "../ui/tooltip";
import { ProfileEditorDrawer } from "./ProfileEditorDrawer";
import { proxyUrlKey } from "./proxyEditorState";

test("the drawer renders disabled Stopping instead of Launch while Stop is pending", () => {
  const html = renderDrawer({ canStop: true, stopPending: true });

  assert.ok(html.includes(t("status.stopping")));
  assert.ok(html.includes("command danger loading"));
  assert.ok(html.includes("disabled"));
  assert.equal(html.includes("class=\"command success\""), false);
});

test("the drawer offers Stop for a locally pending launch before server state arrives", () => {
  const html = renderDrawer({ canStop: true, stopPending: false });

  assert.ok(html.includes(t("actions.stop")));
  assert.equal(html.includes("class=\"command success\""), false);
});

test("an unreadable proxy URL blocks Save, Preflight and Launch on every tab, and says why", () => {
  const base = defaultProfile({ id: "profile-proxy-block-test" });
  const draft = { ...base, proxy: { ...base.proxy, enabled: true, raw: "http://10.0.0.2:8080", host: "10.0.0.2", port: "8080" } };
  const proxyUrlInput = { key: proxyUrlKey(draft), text: "1.2.3.4:8080:user" };

  for (const activeTab of ["runtime", "proxy"] as const) {
    const html = renderDrawer({ canStop: false, stopPending: false }, { activeTab, draft, proxyUrlInput });
    for (const label of ["actions.save", "actions.preflight", "actions.launch"] as const) {
      assert.match(commandTag(html, label), /disabled=""/, `${label} on ${activeTab}`);
    }
    assert.match(html, activeTab === "proxy" ? /class="field-error"/ : /class="inline-error" role="alert"/);
  }

  const switchedOff = { ...draft, proxy: { ...draft.proxy, enabled: false } };
  const html = renderDrawer({ canStop: false, stopPending: false }, { draft: switchedOff, proxyUrlInput });
  assert.doesNotMatch(commandTag(html, "actions.save"), /disabled=""/);
});

/** The opening tag of the drawer command carrying `label`. */
function commandTag(html: string, label: TranslationKey): string {
  const button = html.split("<button").find((part) => part.includes(`</svg>${t(label)}</button>`));
  assert.ok(button, `${label} is rendered`);
  return button.slice(0, button.indexOf(">"));
}

function renderDrawer(
  lifecycle: { canStop: boolean; stopPending: boolean },
  overrides: Partial<Parameters<typeof ProfileEditorDrawer>[0]> = {},
): string {
  const ignore = () => undefined;
  const props: Parameters<typeof ProfileEditorDrawer>[0] = {
    activeTab: "runtime",
    boundExtensionIds: [],
    browserCoreMissing: false,
    busy: "",
    canStop: lifecycle.canStop,
    checkPreflight: async () => undefined,
    checkProxy: async () => undefined,
    close: ignore,
    copyManagedProxyToLocal: ignore,
    deleteProfile: async () => undefined,
    draft: defaultProfile({ id: "profile-drawer-action-test", name: "Drawer Action Test" }),
    draftIsNew: false,
    duplicateProfile: async () => undefined,
    environments: [],
    extensions: [],
    groups: [],
    identityRotationBlocked: false,
    importConfigFromClipboard: async () => undefined,
    launchProfile: async () => undefined,
    localProxyDraftIds: new Set(),
    locale: "zh-CN",
    nameError: "",
    proxies: [],
    proxyCheck: "",
    proxyLibraryDraftIds: {},
    proxyUrlInput: null,
    resolveProxyGeoip: async () => undefined,
    rotateIdentity: ignore,
    saveDraft: async () => null,
    saveDraftProxyToLibrary: async () => undefined,
    setActiveTab: ignore,
    setDraft: ignore,
    setDraftExtensionBinding: async () => undefined,
    setDraftProxyLibraryId: ignore,
    setDraftProxyLocal: ignore,
    setProxyUrlInput: ignore,
    shareConfigToClipboard: async () => undefined,
    stopPending: lifecycle.stopPending,
    stopProfile: async () => undefined,
      t,
    tags: [],
    ...overrides,
  };
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(ProfileEditorDrawer, props),
    ),
  );
}

function t(key: TranslationKey, params?: Record<string, string | number>): string {
  return translate("zh-CN", key, params);
}
