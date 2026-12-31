import assert from "node:assert/strict";
import test from "node:test";
import {
  type BrowserProfile,
  auditProfile,
  buildEffectiveArgPreview,
  buildProxyUrl,
  defaultProfile,
  identitySource,
  normalizeProfile,
  preflightProfile,
} from "./profile";

function untyped(value: unknown): Partial<BrowserProfile> {
  return value as Partial<BrowserProfile>;
}

test("null and wrong nested values fall back to defaults instead of crashing a reader later", () => {
  const profile = normalizeProfile(untyped({
    name: null,
    notes: 7,
    mode: "weird",
    startUrl: null,
    tags: ["a", null, 3],
    proxy: { enabled: true, raw: null, host: null, port: 1080, username: null, bypass: {} },
    fingerprint: { timezone: null, locale: [], webrtcIp: "sometimes", maxTouchPoints: null },
    runtime: { extraArgs: [null, "--mute-audio"], searchEngine: {}, geoip: "yes" },
    viewport: { mode: "huge", width: null, height: "900", userAgent: null, colorScheme: "sepia" },
    advanced: { launchOptionsJson: null, contextOptionsJson: {} },
  }));

  assert.equal(profile.name, "新浏览器配置");
  assert.equal(profile.notes, "7");
  assert.equal(profile.mode, "persistent");
  assert.deepEqual(profile.tags, ["a"]);
  assert.equal(profile.proxy.enabled, true, "a broken endpoint must not turn into a direct connection");
  assert.equal(profile.proxy.host, "");
  assert.equal(profile.proxy.port, "1080", "a number is what a script writes for a port");
  assert.equal(profile.fingerprint.webrtcIp, "off");
  assert.deepEqual(profile.runtime.extraArgs, ["--mute-audio"]);
  assert.equal(profile.runtime.searchEngine, "");
  assert.equal(profile.runtime.geoip, true);
  assert.deepEqual(
    { mode: profile.viewport.mode, width: profile.viewport.width, height: profile.viewport.height, colorScheme: profile.viewport.colorScheme },
    { mode: "native", width: 1920, height: 900, colorScheme: "light" },
  );

  assert.equal(buildProxyUrl(profile.proxy), undefined);
  assert.equal(preflightProfile(profile, { browserVersion: "156.0.8078.47" }).ok, false);
  assert.doesNotThrow(() => normalizeProfile(untyped({ proxy: null, runtime: "x", viewport: [], fingerprint: null, advanced: null, verification: null })));
});

test("the display label an older export stored as the raw URL gives way to host and port", () => {
  const base = defaultProfile().proxy;
  for (const raw of ["未启用", "http://xn--drrp55bchk"]) {
    const profile = normalizeProfile({ proxy: { ...base, enabled: true, raw, host: "1.2.3.4", port: "8080" } });
    assert.equal(profile.proxy.raw, "", raw);
    assert.equal(buildProxyUrl(profile.proxy), "http://1.2.3.4:8080");
    assert.equal(normalizeProfile({ proxy: { ...base, raw } }).proxy.raw, "");
  }
  // Text that is no known label and has nothing to fall back to stays visible to the user.
  assert.equal(normalizeProfile({ proxy: { ...base, enabled: true, raw: "proxy.example" } }).proxy.raw, "proxy.example");
  // An unsupported scheme is not quietly replaced by the http parts next to it.
  const socks4 = normalizeProfile({ proxy: { ...base, enabled: true, raw: "socks4://h:1080", host: "h", port: "1080" } });
  assert.equal(buildProxyUrl(socks4.proxy), undefined);
});

test("the identity follows the last --fingerprint argument, like the launch", () => {
  const withArgs = (extraArgs: string[], seed = "") => {
    const base = defaultProfile();
    return defaultProfile({ runtime: { ...base.runtime, extraArgs }, fingerprint: { ...base.fingerprint, seed } });
  };
  const effective = (profile: BrowserProfile) =>
    buildEffectiveArgPreview(profile).argv.find((arg) => arg.startsWith("--fingerprint="));
  const mixed = (profile: BrowserProfile) =>
    preflightProfile(profile).items.some((item) => item.id === "fingerprint-off-mixed");

  const last = withArgs(["--fingerprint=111", "--fingerprint=222"]);
  assert.deepEqual(identitySource(last), { kind: "arg", value: "222" });
  assert.equal(effective(last), "--fingerprint=222");

  const reEnabled = withArgs(["--fingerprint=off", "--fingerprint=222"]);
  assert.deepEqual(identitySource(reEnabled), { kind: "arg", value: "222" });
  assert.equal(mixed(reEnabled), false);

  const turnedOff = withArgs(["--fingerprint=222", "--fingerprint=off"]);
  assert.deepEqual(identitySource(turnedOff), { kind: "passthrough" });
  assert.equal(mixed(turnedOff), true);

  const overSeed = withArgs(["--fingerprint=222"], "off");
  assert.deepEqual(identitySource(overSeed), { kind: "arg", value: "222" });
  assert.equal(effective(overSeed), "--fingerprint=222");
  assert.equal(auditProfile(overSeed).items.find((item) => item.id === "fingerprint-seed")?.severity, "pass");
  assert.deepEqual(identitySource(withArgs([], "off")), { kind: "passthrough" });
});
