import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { blur, byTag, byText, click, edit, find, findAll, focus, mount, press, type, type TestElement } from "../../testing/reactDom";
import { translate, type TranslationKey } from "../../i18n";
import { DEFAULT_APP_SETTINGS, mergeSettings, type AppSettings, type AppSettingsPatch, type DesktopRuntimeInfo } from "../../shared/settings";
import { ColumnSettingsDrawer } from "../profiles/ColumnSettingsDrawer";
import { TooltipProvider } from "../ui/tooltip";
import { BrowserCoreEnvironmentEditor } from "./BrowserCoreEnvironmentEditor";
import { NetworkSettingsPanel } from "./NetworkSettingsPanel";
import type { SettingsTab } from "./SettingsDrawer";

// Reaches an .svg import, see the test helper.
const { SettingsDrawer } = await import("./SettingsDrawer");

const t = (key: TranslationKey, params?: Record<string, string | number>) => translate("en-US", key, params);

let settings: AppSettings;
let saves: AppSettingsPatch[];

/** Saves the way main.tsx does: the patch goes through the normalisation at once and comes back as props. */
function Host({ initial, render }: {
  initial: AppSettingsPatch;
  render: (settings: AppSettings, save: (patch: AppSettingsPatch) => Promise<void>) => React.ReactNode;
}) {
  const [current, setCurrent] = useState(() => mergeSettings(DEFAULT_APP_SETTINGS, initial));
  settings = current;
  return React.createElement(TooltipProvider, {
    children: render(current, async (patch) => {
      saves.push(patch);
      setCurrent((previous) => mergeSettings(previous, patch));
    }),
  });
}

function mountWith(initial: AppSettingsPatch, render: Parameters<typeof Host>[0]["render"]) {
  saves = [];
  return mount(React.createElement(Host, { initial, render }));
}

/** The control whose `aria-labelledby` or `aria-label` is this text. */
function field(label: string): TestElement {
  return find((element) => {
    if (!byTag("input")(element)) return false;
    if (element.getAttribute("aria-label") === label) return true;
    const id = element.getAttribute("aria-labelledby");
    return Boolean(id) && findAll((candidate) => candidate.getAttribute("id") === id && candidate.textContent === label).length === 1;
  });
}

const alerts = () => findAll((element) => element.className.includes("field-error")).map((element) => element.textContent);

const networkPanel = (current: AppSettings, saveSettings: (patch: AppSettingsPatch) => Promise<void>) =>
  React.createElement(NetworkSettingsPanel, { checkGithubMirrors, saveSettings, settings: current, t });
const checkGithubMirrors = async () => ({ results: [] }) as never;

test("network addresses, the timeout and the Xray path can be typed", async () => {
  const view = await mountWith({ networkTrace: { githubMirrorProviderId: "custom", providerId: "custom" } }, networkPanel);
  assert.deepEqual(alerts(), [t("networkTrace.customUrlMissing")]);

  await type(field(t("networkTrace.customUrl")), "https://example.com/cdn-cgi/trace");
  await blur(field(t("networkTrace.customUrl")));
  assert.equal(settings.networkTrace.customProviderUrl, "https://example.com/cdn-cgi/trace");
  assert.deepEqual(alerts(), []);

  await type(field(t("githubMirror.customPrefix")), "https://gh-proxy.com");
  await press(field(t("githubMirror.customPrefix")), "Enter");
  assert.equal(settings.networkTrace.customGithubMirrorPrefix, "https://gh-proxy.com/");

  await edit(field(t("networkTrace.timeout")), "");
  await type(field(t("networkTrace.timeout")), "15");
  await blur(field(t("networkTrace.timeout")));
  assert.equal(settings.networkTrace.timeoutSeconds, 15);

  await type(field(t("xray.customBinaryPath")), "C:\\Program Files\\Xray\\xray.exe");
  await blur(field(t("xray.customBinaryPath")));
  assert.equal(settings.xray.customBinaryPath, "C:\\Program Files\\Xray\\xray.exe");
  assert.equal(saves.length, 4);

  // An address that cannot be used is reported and leaves the stored one in place.
  await edit(field(t("networkTrace.customUrl")), "ftp://example.com");
  await blur(field(t("networkTrace.customUrl")));
  assert.deepEqual(alerts(), [t("settings.httpUrlInvalid")]);
  assert.equal(settings.networkTrace.customProviderUrl, "https://example.com/cdn-cgi/trace");
  await view.unmount();
  assert.equal(saves.length, 4);
});

const ENV_ROWS = [
  { description: "", enabled: true, id: "one", key: "CLOAKBROWSER_MY_TOKEN", sensitive: true, value: "secret-1", valueKind: "secret" as const },
  { description: "", enabled: true, id: "two", key: "CLOAKBROWSER_OTHER", sensitive: false, value: "x", valueKind: "text" as const },
];
const envEditor = (current: AppSettings, save: (patch: AppSettingsPatch) => Promise<void>) =>
  React.createElement(BrowserCoreEnvironmentEditor, { binary: current.binary, saveBinary: (binary) => void save({ binary }), t });
const envRows = () => settings.binary.customEnvVars.map((row) => `${row.key}=${row.value}`);

test("no name typed into an environment row can delete the row", async () => {
  const before = ENV_ROWS.map((row) => `${row.key}=${row.value}`);
  const view = await mountWith({ binary: { customEnvVars: ENV_ROWS } }, envEditor);
  const name = () => field(`${t("browserCore.envKeyOptions")} CLOAKBROWSER_MY_TOKEN`);
  for (const [typed, reason] of [
    ["", t("browserCore.envKeyInvalid")],
    ["MY-TOKEN", t("browserCore.envKeyInvalid")],
    ["OTHER", t("browserCore.envKeyDuplicate", { key: "CLOAKBROWSER_OTHER" })],
    ["cloakbrowser_license_key", t("browserCore.envPanelSettingBlocked")],
  ] as const) {
    await edit(name(), typed);
    assert.deepEqual(envRows(), before, `while "${typed}" is in the field`);
    await blur(name());
    assert.deepEqual(envRows(), before);
    assert.equal(name().value, "MY_TOKEN");
    assert.deepEqual(alerts(), [reason]);
  }
  assert.equal(saves.length, 0);

  await edit(name(), "");
  await type(name(), "new_name");
  await blur(name());
  assert.deepEqual(envRows(), ["CLOAKBROWSER_NEW_NAME=secret-1", before[1]]);
  assert.deepEqual(alerts(), []);

  const value = field(`${t("browserCore.envValue")} CLOAKBROWSER_NEW_NAME`);
  await edit(value, "secret 2");
  await view.unmount();
  assert.deepEqual(envRows()[0], "CLOAKBROWSER_NEW_NAME=secret-1", "the last render before the unmount");
  assert.equal(saves.at(-1)?.binary?.customEnvVars?.[0]?.value, "secret 2");
});

test("a column width is typed as a whole and leaves the other columns alone", async () => {
  const columns = DEFAULT_APP_SETTINGS.table.columns.map((column) => (column.id === "proxy" ? { ...column, visible: true } : column));
  const view = await mountWith({ table: { columns } }, (current, saveSettings) =>
    React.createElement(ColumnSettingsDrawer, { close: () => undefined, saveSettings, settings: current, t }));
  const label = t("table.columnWidth", { column: t("table.ip") });
  await edit(field(label), "");
  await type(field(label), "110");
  await press(field(label), "Escape");
  const column = (id: string) => settings.table.columns.find((item) => item.id === id);
  assert.equal(column("ip")?.width, 110);
  assert.equal(column("proxy")?.visible, true);
  assert.equal(saves.length, 1);
  await view.unmount();
});

const runtime = { api: { host: "127.0.0.1", port: 45678, tokenRequired: true }, platform: "macos", shell: "desktop" } as DesktopRuntimeInfo;

function settingsDrawer(tab: SettingsTab, openSidecarEndpoint: (port?: number) => Promise<void> = async () => undefined) {
  return (current: AppSettings, saveSettings: (patch: AppSettingsPatch) => Promise<void>) =>
    React.createElement(SettingsDrawer, {
      about: { openSidecarEndpoint },
      activeTab: tab,
      busy: "",
      checkGithubMirrors,
      close: () => undefined,
      onTabChange: () => undefined,
      runtime,
      saveSettings,
      settings: current,
      t,
    } as unknown as React.ComponentProps<typeof SettingsDrawer>);
}

test("fonts and sizes in the settings drawer are typed as a whole", async () => {
  const view = await mountWith({}, settingsDrawer("general"));
  await edit(field(t("settings.monoFont")), "");
  await type(field(t("settings.monoFont")), "Fira Code");
  await focus(field(t("settings.baseFontSize")));
  assert.equal(settings.appearance.monoFontFamily, "Fira Code");
  await edit(field(t("settings.baseFontSize")), "");
  await type(field(t("settings.baseFontSize")), "14");
  // Clicking another control has to keep both the pending size and its own change.
  await click(find(byText("button", t("settings.compact"))));
  assert.equal(settings.appearance.baseFontSize, 14);
  assert.equal(settings.appearance.density, "compact");
  await view.unmount();
});

test("the maintenance address opens through the shell's own command, with the sidecar's port", async () => {
  const ports: unknown[] = [];
  const view = await mountWith({ desktop: { advancedWebEntry: true } }, settingsDrawer("advanced", async (port) => { ports.push(port); }));
  let prevented = false;
  const listener = (event: Event) => { prevented = event.defaultPrevented; };
  window.addEventListener("click", listener);
  await click(find(byText("a", "http://127.0.0.1:45678")));
  window.removeEventListener("click", listener);
  assert.deepEqual(ports, [45678]);
  assert.ok(prevented);
  await view.unmount();
});
