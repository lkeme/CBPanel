import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translate, type TranslationKey } from "../../i18n";
import { defaultProfile, type BrowserProfile, type SessionSummary } from "../../shared/profile";
import { DEFAULT_PROFILE_COLUMNS } from "../../shared/settings";
import { ProfileTable } from "./ProfileTable";

const PROFILE_ID = "profile-action-test";
const STARTED_AT = "2026-08-26T08:00:00.000Z";

test("a local pending launch exposes an enabled Stop before a server session exists", () => {
  const html = renderTable({ pendingLaunch: true });

  assert.ok(html.includes(t("actions.stop")));
  assert.equal(html.includes(t("actions.open")), false);
  assert.equal(html.includes("disabled"), false);
});

test("a profile-local Stop request keeps Stop visible and disables duplicate clicks", () => {
  const html = renderTable({ pendingStop: true });

  assert.ok(html.includes(t("status.stopping")));
  assert.ok(html.includes("row-primary danger loading"));
  assert.ok(html.includes("disabled"));
  assert.equal(html.includes(t("actions.open")), false);
});

test("an authoritative stopping session cannot expose Launch", () => {
  const html = renderTable({ session: session("stopping") });

  assert.ok(html.includes(t("status.stopping")));
  assert.equal(html.includes(t("actions.open")), false);
});

test("an idle stopped profile exposes Launch", () => {
  const html = renderTable({ session: session("stopped") });

  assert.ok(html.includes(t("actions.open")));
  assert.equal(html.includes(t("actions.stop")), false);
});

test("an empty collection offers a clear next action", () => {
  const html = renderTable({ empty: true });

  assert.doesNotMatch(html, /empty-panel-title|empty-panel-description/);
  assert.ok(html.includes(t("actions.new")));
});

test("an empty filtered collection offers a reset action", () => {
  const html = renderTable({ empty: true, filtered: true });

  assert.ok(html.includes(t("empty.noResultsTitle")));
  assert.ok(html.includes(t("filter.reset")));
});

test("an empty row selection does not highlight the first profile", () => {
  const html = renderTable({});

  assert.equal(html.includes("profile-table-row active"), false);
});

test("a removed proxy is named as such and never shown as a direct connection", () => {
  const base = defaultProfile().proxy;
  const removed = renderTable({
    columnIds: ["proxy", "ip"],
    proxy: { ...base, enabled: true, removed: { proxyName: "Node A", subscriptionName: "Provider", removedAt: "" } },
  });
  assert.ok(removed.includes(t("table.proxyRemoved")));
  assert.ok(removed.includes("Node A"));
  assert.doesNotMatch(removed, /(?:proxy|ip)-cell direct/);
  const disabled = renderTable({
    columnIds: ["proxy", "ip"],
    proxy: { ...base, enabled: true, removed: { proxyName: "Node A", subscriptionName: "", removedAt: "", disabled: true } },
  });
  assert.ok(disabled.includes(t("table.proxyDisabled")));
  assert.doesNotMatch(disabled, /(?:proxy|ip)-cell direct/);

  const incomplete = renderTable({ columnIds: ["proxy", "ip"], proxy: { ...base, enabled: true } });
  assert.ok(incomplete.includes(t("table.proxyIncomplete")));
  assert.doesNotMatch(incomplete, /(?:proxy|ip)-cell direct/);
  const direct = renderTable({ columnIds: ["proxy", "ip"] });
  assert.match(direct, /proxy-cell direct/);
  assert.match(direct, /ip-cell direct/);
});

function renderTable(options: {
  columnIds?: string[];
  proxy?: BrowserProfile["proxy"];
  pendingLaunch?: boolean;
  pendingStop?: boolean;
  session?: SessionSummary;
  empty?: boolean;
  filtered?: boolean;
}): string {
  const columnIds = options.columnIds ?? ["actions"];
  const columns = DEFAULT_PROFILE_COLUMNS.filter((column) => columnIds.includes(column.id));
  assert.equal(columns.length, columnIds.length);
  return renderToStaticMarkup(
    React.createElement(ProfileTable, {
      allPageSelected: false,
      browserCoreMissing: false,
      columns,
      createProfile: () => undefined,
      environments: [],
      hasActiveFilters: Boolean(options.filtered),
      launchProfile: async () => undefined,
      locale: "zh-CN",
      pendingLaunchIds: options.pendingLaunch ? new Set([PROFILE_ID]) : new Set<string>(),
      pendingStopIds: options.pendingStop ? new Set([PROFILE_ID]) : new Set<string>(),
      profiles: options.empty ? [] : [defaultProfile({ id: PROFILE_ID, name: "Action Test", proxy: options.proxy })],
      proxies: [],
      selectProfile: () => undefined,
      resetFilters: () => undefined,
      selectedId: "",
      selectedIds: new Set<string>(),
      sessionsByProfileId: new Map(options.session ? [[PROFILE_ID, options.session]] : []),
      stopProfile: async () => undefined,
      t,
      tagFilters: [],
      toggleCurrentPageSelected: () => undefined,
      toggleSelected: () => undefined,
      toggleTagFilter: () => undefined,
      totalProfiles: options.empty && !options.filtered ? 0 : 1,
    }),
  );
}

function session(status: SessionSummary["status"]): SessionSummary {
  return { profileId: PROFILE_ID, status, startedAt: STARTED_AT };
}

function t(key: TranslationKey, params?: Record<string, string | number>): string {
  return translate("zh-CN", key, params);
}
