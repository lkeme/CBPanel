import assert from "node:assert/strict";
import test from "node:test";

import { defaultProfile } from "../shared/profile";
import { mayRevealProfile, viewForCoreInstallState } from "./backgroundNavigation";

const edited = defaultProfile({ id: "profile-b", name: "B" });
const idle = { baseline: edited, draft: structuredClone(edited), draftIsNew: false, drawerMode: null, profileId: "profile-a" } as const;

test("a failed background launch opens its details when nothing is lost by it", () => {
  assert.equal(mayRevealProfile(idle), true);
  assert.equal(mayRevealProfile({ ...idle, drawerMode: "details" }), true);
  assert.equal(mayRevealProfile({ ...idle, baseline: null, draft: null }), true);
});

test("a failed background launch never replaces the environment being edited", () => {
  assert.equal(mayRevealProfile({ ...idle, drawerMode: "edit" }), false);
  assert.equal(mayRevealProfile({ ...idle, draftIsNew: true, drawerMode: "edit" }), false);
  // Closing the editor keeps the edits, and selecting another environment would drop them.
  assert.equal(mayRevealProfile({ ...idle, draft: { ...edited, notes: "typed" } }), false);
});

test("a failure of the edited environment itself still shows its details", () => {
  assert.equal(mayRevealProfile({ ...idle, drawerMode: "edit", profileId: edited.id }), true);
});

test("open settings and column drawers are left alone", () => {
  assert.equal(mayRevealProfile({ ...idle, drawerMode: "settings" }), false);
  assert.equal(mayRevealProfile({ ...idle, drawerMode: "columns" }), false);
});

test("the core install state moves only the two pages it concerns, and no open drawer", () => {
  assert.equal(viewForCoreInstallState(false, "profiles", false), "runtimeCheck");
  assert.equal(viewForCoreInstallState(true, "runtimeCheck", false), "profiles");
  assert.equal(viewForCoreInstallState(false, "proxies", false), null);
  assert.equal(viewForCoreInstallState(true, "profiles", false), null);
  assert.equal(viewForCoreInstallState(false, "profiles", true), null);
  assert.equal(viewForCoreInstallState(true, "runtimeCheck", true), null);
});
