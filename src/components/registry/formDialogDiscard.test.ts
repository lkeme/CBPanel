import assert from "node:assert/strict";
import test from "node:test";
import React from "react";

import { byTag, byText, click, edit, find, findAll, mount, press, settle } from "../../testing/reactDom";
import type { ProxyImportOutcome } from "../../hooks/useProxyActions";
import type { ProxyEntity } from "../../shared/entities";
import { BrowserCoreImportDialog } from "../browser-core/BrowserCoreImportDialog";
import { TooltipProvider } from "../ui/tooltip";
import {
  ExtensionImportDialog,
  ProxyAddDialog,
  ProxyEditorDialog,
  ProxySubscriptionDialog,
  RegistryEntityDialog,
  TextInputDialog,
} from "./RegistryDialogs";

const t = (key: string) => key;
const field = (placeholder: string) => () => find((element) => element.getAttribute("placeholder") === placeholder);
const asking = () => findAll(byText("h2", "confirm.discardInputTitle")).length === 1;

let closed = 0;
const base = { busy: "", close: () => { closed += 1; }, t };
const open = (dialog: unknown, props: object) =>
  mount(React.createElement(TooltipProvider, null, React.createElement(dialog as React.FC<object>, { ...base, ...props })));

const proxy = { id: "p", name: "P", scheme: "http", host: "10.0.0.1", port: "8080" } as ProxyEntity;
const dialogs: Array<[string, unknown, object, () => ReturnType<typeof find>]> = [
  ["new proxy", ProxyEditorDialog, { mode: "create" }, field("proxy.editor.namePlaceholder")],
  ["proxy", ProxyEditorDialog, { mode: "edit", proxy }, field("placeholder.proxyUrl")],
  ["add proxies", ProxyAddDialog, {}, field("placeholder.proxyHost")],
  ["subscription", ProxySubscriptionDialog, { mode: "create" }, field("subscription.urlPlaceholder")],
  ["group", RegistryEntityDialog, { kind: "group", mode: "create" }, field("registry.editor.groupPlaceholder")],
  ["text", TextInputDialog, { state: { title: "x", label: "x", confirmLabel: "x", defaultValue: "a", onConfirm: async () => undefined } }, () => find(byTag("input"))],
  ["extension", ExtensionImportDialog, { state: { kind: "zip" } }, field("extension.import.filePlaceholder")],
  ["core", BrowserCoreImportDialog, {
    setState: () => undefined,
    state: { filePath: "/x.zip", targetChannel: "private", analysis: { requiresVersionHint: true, targetChannel: "private", operation: "blocked" } },
  }, () => find((element) => element.getAttribute("aria-label") === "browserCore.importFullVersion")],
];

test("Escape closes an untouched form dialog and asks once something was typed", async () => {
  for (const [name, dialog, props, input] of dialogs) {
    closed = 0;
    const view = await open(dialog, props);
    await press(document.body, "Escape");
    assert.equal(closed, 1, `${name}: untouched`);

    const original = input().value;
    await edit(input(), "typed");
    // Inside the field and, as right after the dialog opened, with the focus elsewhere.
    for (const target of [input(), document.body]) {
      await press(target, "Escape");
      assert.ok(asking(), name);
      await settle();
      // Escape answers the question; the form underneath stays as it was.
      await press(document.activeElement!, "Escape");
      assert.ok(!asking(), name);
      assert.equal(closed, 1, name);
      assert.equal(input().value, "typed", name);
    }

    await press(document.body, "Escape");
    await click(find(byText("button", "confirm.discardNewProfileKeep")));
    assert.ok(!asking(), name);
    await press(document.body, "Escape");
    await click(find(byText("button", "confirm.discardNewProfileConfirm")));
    assert.equal(closed, 2, name);
    await click(find(byText("button", "confirm.discardNewProfileKeep")));

    await edit(input(), original);
    await press(document.body, "Escape");
    assert.equal(closed, 3, `${name}: typed and taken back`);
    await view.unmount();
  }
});

test("a pasted proxy list is worth asking about until all of it was imported", async () => {
  closed = 0;
  let failedTotal = 1;
  const outcome = () => ({ result: { imported: [], failed: [], failedTotal, skipped: 0, total: 1 } }) as unknown as ProxyImportOutcome;
  const view = await open(ProxyAddDialog, { importLinks: async () => outcome() });
  await click(find(byText("button", "proxy.add.batch")));
  await edit(find(byTag("textarea")), "socks5://10.0.0.1:1080");
  for (const failures of [1, 0]) {
    failedTotal = failures;
    await click(find(byText("button", "proxy.import.run")));
    await press(document.body, "Escape");
    assert.equal(asking(), failures > 0);
    if (failures > 0) await press(document.body, "Escape");
  }
  assert.equal(closed, 1);
  await view.unmount();
});
