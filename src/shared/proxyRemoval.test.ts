import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProfileConfigShare,
  buildLaunchPreview,
  createProfileConfigShareString,
  defaultProfile,
  maskProfileSecrets,
  normalizeProfile,
  parseProfileConfigShareString,
  preflightProfile,
} from "./profile";
import { pendingProxyRemoval } from "./proxyRemoval";

const REMOVED = { proxyName: "Node A", subscriptionName: "Provider", removedAt: "2026-12-01T00:00:00.000Z" };
const blocked = () => defaultProfile({ proxy: { ...defaultProfile().proxy, enabled: true, removed: REMOVED } });

test("an environment whose proxy was removed fails preflight and cannot build a launch", () => {
  const profile = blocked();
  assert.throws(() => buildLaunchPreview(profile), (error: unknown) => (error as { code?: string }).code === "PROXY_REMOVED");
  const report = preflightProfile(profile);
  assert.equal(report.ok, false);
  const item = report.items.find((entry) => entry.id === "proxy-config");
  assert.equal(item?.severity, "fail");
  assert.deepEqual(item?.detail, { key: "proxy.removed.bySubscription", params: { proxy: "Node A", subscription: "Provider" } });
});

test("a proxy disabled in the trash is named as disabled, also after the profile is stored", () => {
  const profile = normalizeProfile({ ...blocked(), proxy: { ...blocked().proxy, removed: { ...REMOVED, disabled: true } } });
  assert.equal(profile.proxy.removed?.disabled, true);
  const item = preflightProfile(profile).items.find((entry) => entry.id === "proxy-config");
  assert.equal(item?.severity, "fail");
  assert.equal((item?.detail as { key?: string }).key, "proxy.removed.disabled");
  assert.throws(() => buildLaunchPreview(profile), /已停用/);
});

test("only another proxy or an explicit direct connection ends the removal", () => {
  const profile = normalizeProfile(blocked());
  assert.deepEqual(profile.proxy.removed, REMOVED);
  assert.deepEqual(normalizeProfile({ ...profile, notes: "edited" }).proxy.removed, REMOVED);
  assert.ok(pendingProxyRemoval({ ...profile.proxy, host: "half.typed" }));

  const replaced = normalizeProfile({ ...profile, proxy: { ...profile.proxy, host: "h", port: "8080" } });
  assert.equal("removed" in replaced.proxy, false);
  const direct = normalizeProfile({ ...profile, proxy: { ...profile.proxy, enabled: false } });
  assert.equal("removed" in direct.proxy, false);
  assert.doesNotThrow(() => buildLaunchPreview(direct));
  assert.equal("removed" in normalizeProfile({}).proxy, false, "profiles from before the field stay as they were");
});

test("the removal travels with a share string and a masked export", () => {
  const profile = blocked();
  const shared = applyProfileConfigShare(defaultProfile(), parseProfileConfigShareString(createProfileConfigShareString(profile)));
  assert.deepEqual(shared.proxy.removed, REMOVED);
  assert.deepEqual(maskProfileSecrets(profile).proxy.removed, REMOVED);
});
