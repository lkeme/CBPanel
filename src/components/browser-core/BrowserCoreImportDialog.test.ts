import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translate, type TranslationKey } from "../../i18n";
import type { BrowserCoreImportAnalysis } from "../../shared/browserCore";
import { TooltipProvider } from "../ui/tooltip";
import {
  BrowserCoreImportDialog,
  importStateForVersionHint,
  importVersionHintNeedsValidation,
  useImportAnalysis,
  type BrowserCoreImportDialogState,
} from "./BrowserCoreImportDialog";

// The refusal sentence the server sends for direct API consumers. It is English whatever the UI locale
// is, so no rendered state may show it while a translated reason code is available.
const SERVER_SENTENCE = "A browser session is running. Stop it first — importing this version replaces the build it may be using.";

test("a refusal shows the translated reason, not the server's English sentence", () => {
  const html = renderDialog({
    allowed: false,
    reason: SERVER_SENTENCE,
    reasonCode: "sessions-running",
  });

  assert.ok(html.includes(t("browserCore.importRefusalSessionsRunning")));
  assert.equal(html.includes(SERVER_SENTENCE), false);
});

// A code this build does not know must still say something: the English sentence beats an empty dash.
test("a refusal code the panel does not know falls back to the server's sentence", () => {
  const html = renderDialog({
    allowed: false,
    reason: SERVER_SENTENCE,
    reasonCode: undefined,
  });

  assert.ok(html.includes(SERVER_SENTENCE));
});

test("a refusal disables the import button", () => {
  const html = renderDialog({ allowed: false, reasonCode: "unverified-package" });

  assert.match(html, new RegExp(`<button[^>]*disabled[^>]*>${t("browserCore.confirmImport")}</button>`));
});

test("an allowed analysis enables the import button", () => {
  const html = renderDialog({ allowed: true });

  assert.match(html, new RegExp(`<button(?:(?!disabled)[^>])*>${t("browserCore.confirmImport")}</button>`));
});

// The cache row is the server's targetCacheDir verbatim. It used to be rewritten client-side when the
// tier control moved, which is how a path the analysis had never judged reached the panel.
test("the cache row shows the directory the server judged", () => {
  const html = renderDialog({ allowed: true, targetCacheDir: "D:/cache/chromium-146.0.7680.177.5-pro" });

  assert.ok(html.includes("D:/cache/chromium-146.0.7680.177.5-pro"));
});

// The analysis reports these as API tokens. Rendered verbatim they read as "导入类型：reinstall" and a
// tier cell of "free" — the panel's own vocabulary is right there.
test("the operation kind and the tier are translated, never printed as raw tokens", () => {
  const html = renderDialog({ allowed: true, operation: "reinstall", targetTier: "pro" });

  assert.ok(html.includes(t("browserCore.importAllowed", { operation: t("browserCore.importKindReinstall") })));
  assert.equal(html.includes(">reinstall<"), false);
  assert.equal(html.includes(">pro<"), false);
  assert.ok(html.includes(t("browserCore.tierPro")));
});

function t(key: TranslationKey, params?: Record<string, string | number>): string {
  return translate("en-US", key, params);
}

function analysis(patch: Partial<BrowserCoreImportAnalysis> = {}): BrowserCoreImportAnalysis {
  return {
    filePath: "D:/downloads/cloakbrowser-windows-x64.zip",
    fileName: "cloakbrowser-windows-x64.zip",
    fileSize: 1024,
    sha256: "a".repeat(64),
    platform: "windows-x64",
    targetTier: "free",
    currentVersion: "146.0.7680.177.5",
    importedVersion: "146.0.7680.177.5",
    operation: "reinstall",
    allowed: true,
    targetCacheDir: "D:/cache/chromium-146.0.7680.177.5",
    ...patch,
  };
}

// The channel is chosen by the card that opened the dialog, so the dialog never offers a second one: a
// selector here would let the package land in a cache the operator is not looking at.
test("the import dialog names the target channel but never offers to change it", () => {
  for (const targetChannel of ["official", "private"] as const) {
    const html = renderDialog({ targetChannel });
    assert.ok(html.includes(t(targetChannel === "private" ? "browserCore.channelPrivate" : "browserCore.channelOfficial")), targetChannel);
    assert.doesNotMatch(html, /aria-pressed/, targetChannel);
  }
});

test("a private four-part archive requests a full build version instead of enabling an unverified import", () => {
  const html = renderDialog({
    targetChannel: "private", allowed: false, requiresVersionHint: true, embeddedVersion: "159.0.8154.58",
    currentVersion: "", importedVersion: undefined, reasonCode: "version-hint-required",
  });
  assert.ok(html.includes(t("browserCore.importFullVersion")));
  assert.ok(html.includes(t("browserCore.importFullVersionHelp", { version: "159.0.8154.58" })));
  assert.ok(html.includes(t("browserCore.importRefusalVersionHint")));
  assert.ok(!html.includes("156.0.8078.47.1"));
  assert.ok(!html.includes("-&gt;"));
  assert.match(html, new RegExp(`<button[^>]*disabled[^>]*>${t("browserCore.confirmImport")}</button>`));
});

test("a validated archive revision is visible and ready to confirm on a fresh install", () => {
  const html = renderDialog({
    targetChannel: "private", requiresVersionHint: true, embeddedVersion: "159.0.8154.58",
    currentVersion: "", versionHint: "159.0.8154.58.1", importedVersion: "159.0.8154.58.1", operation: "install",
  });
  assert.ok(html.includes('value="159.0.8154.58.1"'));
  assert.ok(html.includes(t("browserCore.importKindInstall")));
  assert.ok(!html.includes("-&gt;"));
  assert.match(html, new RegExp(`<button(?:(?!disabled)[^>])*>${t("browserCore.confirmImport")}</button>`));
});

test("editing the full build version invalidates the verdict and confirmation waits for server reanalysis", () => {
  const initial: NonNullable<BrowserCoreImportDialogState> = {
    filePath: "D:/cloakbrowser-windows-x64.zip", targetChannel: "private",
    analysis: analysis({ targetChannel: "private", allowed: false, requiresVersionHint: true, embeddedVersion: "156.0.8078.47" }),
  };
  assert.equal(importVersionHintNeedsValidation(initial, "156.0.8078.47.2"), true);
  const reanalyzing = importStateForVersionHint(initial, " 156.0.8078.47.2 ")!;
  assert.equal(reanalyzing.analysis, undefined);
  assert.equal(reanalyzing.versionHint, "156.0.8078.47.2");
  const validated = { ...reanalyzing, analysis: analysis({ targetChannel: "private", allowed: true, versionHint: "156.0.8078.47.2", importedVersion: "156.0.8078.47.2" }) };
  assert.equal(importVersionHintNeedsValidation(validated, "156.0.8078.47.2"), false);
  assert.equal(importVersionHintNeedsValidation(validated, "156.0.8078.47.3"), true);
});

function renderDialog(patch: Partial<BrowserCoreImportAnalysis> = {}): string {
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(BrowserCoreImportDialog, {
        analyzeImport: async () => analysis(patch),
        busy: "",
        close: () => undefined,
        installImport: async () => undefined,
        setState: () => undefined,
        state: {
          filePath: "D:/downloads/cloakbrowser-windows-x64.zip",
          analysis: analysis(patch),
        },
        t,
      }),
    ),
  );
}

// A static render runs no effects, so the hook is mounted on the few DOM members React touches for a
// component that renders nothing.
test("re-rendering with new callbacks neither restarts nor discards a running analysis", async () => {
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
  const container = { ...listeners, nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: { ...listeners, nodeType: 9 } };
  const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  globals.window = { HTMLIFrameElement: class {} };
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(container as unknown as Element);
  try {
    let state: NonNullable<BrowserCoreImportDialogState> = { filePath: "D:/cloakbrowser-windows-x64.zip", targetChannel: "official" };
    let requests = 0;
    let answer!: (value: BrowserCoreImportAnalysis) => void;
    const pending = new Promise<BrowserCoreImportAnalysis>((resolve) => { answer = resolve; });
    function Host() {
      useImportAnalysis({
        analyzeImport: () => { requests += 1; return pending; },
        setState: (next) => { state = (typeof next === "function" ? next(state) : next)!; },
        state,
      });
      return null;
    }
    for (let render = 0; render < 3; render += 1) await act(async () => root.render(React.createElement(Host)));
    assert.equal(requests, 1);
    await act(async () => answer(analysis()));
    assert.equal(state.analysis?.importedVersion, "146.0.7680.177.5");

    // A new version hint is a new question, and does ask the server again.
    state = importStateForVersionHint(state, "156.0.8078.47.2")!;
    await act(async () => root.render(React.createElement(Host)));
    assert.equal(requests, 2);
  } finally {
    await act(async () => root.unmount());
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});
