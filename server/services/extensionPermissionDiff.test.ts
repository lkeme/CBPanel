import assert from "node:assert/strict";
import test from "node:test";

import { extensionPermissionIncreases } from "./extensionPermissionDiff";

test("permission diff treats optional-to-required promotion as a privilege increase", () => {
  const previous = {
    permissions: ["storage", "tabs"],
    hostPermissions: ["https://required.test/*"],
    optionalPermissions: ["cookies", "bookmarks"],
    optionalHostPermissions: ["https://optional.test/*"],
  };
  assert.deepEqual(extensionPermissionIncreases(previous, {
    permissions: ["storage", "cookies"],
    hostPermissions: ["https://required.test/*", "https://optional.test/*"],
    optionalPermissions: ["tabs", "bookmarks", "history"],
    optionalHostPermissions: [],
  }), ["cookies", "history", "https://optional.test/*"]);
});

test("permission diff does not flag unchanged or required-to-optional reductions", () => {
  assert.deepEqual(extensionPermissionIncreases({
    permissions: ["cookies"],
    hostPermissions: ["https://example.test/*"],
    optionalPermissions: ["history"],
    optionalHostPermissions: ["https://optional.test/*"],
  }, {
    permissions: [],
    hostPermissions: [],
    optionalPermissions: ["cookies", "history"],
    optionalHostPermissions: ["https://example.test/*", "https://optional.test/*"],
  }), []);
});

test("host patterns filed under permissions are the same declaration as host permissions", () => {
  const drifted = { permissions: ["storage", "https://a.test/*"], hostPermissions: [], optionalPermissions: ["https://b.test/*"] };
  const normalized = {
    permissions: ["storage"],
    hostPermissions: ["https://a.test/*"],
    optionalPermissions: [],
    optionalHostPermissions: ["https://b.test/*"],
  };
  assert.deepEqual(extensionPermissionIncreases(drifted, normalized), []);
  assert.deepEqual(extensionPermissionIncreases(normalized, drifted), []);
  assert.deepEqual(
    extensionPermissionIncreases(drifted, { ...normalized, hostPermissions: ["https://a.test/*", "https://c.test/*"] }),
    ["https://c.test/*"],
  );
});
