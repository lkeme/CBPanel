import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translate, type TranslationKey } from "../../i18n";
import type { ExtensionEntity } from "../../shared/entities";
import { defaultProfile, setRuntimeQuickArg } from "../../shared/profile";
import { click, find, findAll, mount } from "../../testing/reactDom";
import { TooltipProvider } from "../ui/tooltip";
import { ExtensionBindingPanel } from "./ProfileEditorAdvancedPanels";

function extension(id: string, status: ExtensionEntity["status"] = "enabled"): ExtensionEntity {
  return {
    id, name: id, status, sourceKind: "local-directory", sourceUrl: "", localPath: `/extensions/${id}`,
    version: "1.0", description: "", installState: "installed", updatePolicy: "pinned",
    permissions: [], hostPermissions: [], permissionRisks: [], createdAt: "", updatedAt: "",
  };
}

test("the editor shows only the disabled badge in the title and keeps the binding controls available", async () => {
  const changes: [string, boolean][] = [];
  const render = (extensions: ExtensionEntity[], boundExtensionIds: string[]) => React.createElement(ExtensionBindingPanel, {
    extensions, boundExtensionIds, busy: "", draft: defaultProfile(), draftIsNew: false, t,
    setDraftExtensionBinding: async ({ id }, bound) => { changes.push([id, bound]); },
  });
  const off = extension("off", "disabled");
  const panel = await mount(render([extension("available"), off, extension("hidden", "disabled")], ["off"]));
  const rows = () => findAll((element) => element.className.split(" ").includes("extension-binding-row"));
  const toggle = (row: Element) => find((element) => element.className.includes("binding-toggle"), row);
  const [available, disabled] = rows();
  assert.equal(rows().length, 2);
  const badge = find((element) => element.className === "entity-badge", panel.container);
  assert.equal(badge.textContent, t("status.disabled"));
  assert.ok(find((element) => element.className === "extension-binding-title", disabled).contains(badge));
  assert.equal(findAll((element) => element.className === "extension-binding-note", disabled).length, 0);
  assert.match(disabled.className, /is-disabled/);
  assert.doesNotMatch(panel.container.textContent ?? "", /已安装|已绑定|未绑定/);
  assert.equal(toggle(available).getAttribute("aria-label"), "绑定");
  assert.equal(toggle(disabled).getAttribute("aria-label"), "解绑");
  await click(toggle(available));
  await click(toggle(disabled));
  assert.deepEqual(changes, [["available", true], ["off", false]]);

  await panel.render(render([off], []));
  assert.equal(rows().length, 0);
  assert.ok(find((element) => element.tagName === "STRONG" && element.textContent === t("editor.noEnabledExtensions")));
  await panel.render(render([extension("off")], ["off"]));
  assert.doesNotMatch(rows()[0].textContent ?? "", /已绑定|已停用/);
  assert.equal(toggle(rows()[0]).getAttribute("aria-label"), "解绑");
});

// The identity read-out moved to the launch tab, and the manual path list is gone (directories come from
// the extension library alone), so this file covers the one panel that remains: the extension library.
test("extension binding explains an ephemeral profile instead of failing at launch", () => {
  const ephemeral = renderExtensions(defaultProfile({ mode: "ephemeral" }));
  assert.ok(ephemeral.includes(t("editor.extensionNeedsPersistentMode")));

  const persistent = renderExtensions(defaultProfile({ mode: "persistent" }));
  assert.equal(persistent.includes(t("editor.extensionNeedsPersistentMode")), false);
});

// An unsaved draft cannot bind, and the reason rides on a mask over the whole extension surface — the
// library and the manual path list together, since both are "extensions" to an operator. The panel
// itself no longer owns that mask: it is one frame, drawn by the runtime tab around both halves.
test("the library panel carries no mask of its own and no notice bar", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(ExtensionBindingPanel, {
        boundExtensionIds: [],
        busy: "",
        draft: defaultProfile(),
        draftIsNew: true,
        extensions: [],
        setDraftExtensionBinding: async () => undefined,
        t,
      }),
    ),
  );
  assert.equal(html.includes("extension-surface-mask"), false);
  assert.equal(html.includes("extension-binding-mask"), false);
  assert.doesNotMatch(html, /<div class="preflight-empty">[^<]*先保存环境/);
});

// Kept as a guard: the quick-arg flags are what the fingerprint tab and the proxy row depend on, so a
// change that drops one from the profile should fail here rather than at launch.
test("quick args still write their flags onto the profile", () => {
  const enabled = setRuntimeQuickArg(defaultProfile(), "fingerprint-off", true);
  assert.ok(enabled.runtime.extraArgs.includes("--fingerprint=off"));
});

function renderExtensions(draft: ReturnType<typeof defaultProfile>): string {
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(ExtensionBindingPanel, {
        boundExtensionIds: [],
        busy: "",
        draft,
        draftIsNew: false,
        extensions: [],
        setDraftExtensionBinding: async () => undefined,
        t,
      }),
    ),
  );
}

/** zh-CN is statically imported, so translate resolves synchronously and the assertions read as user-visible text. */
function t(key: TranslationKey, params?: Record<string, string | number>): string {
  return translate("zh-CN", key, params);
}
