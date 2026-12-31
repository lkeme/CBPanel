import assert from "node:assert/strict";
import test from "node:test";
import { type BrowserProfile, buildProxyUrl, defaultProfile, maskProfileSecrets, normalizeProfile } from "./profile";
import { assertImportableProfile, keepStoredProxySecrets, stripMaskedSecrets } from "./profileImport";

const VLESS = "vless://b831381d-6324-4d53-ad4f-8cda48b30811@a.example.com:443?security=tls#Node";

function exported(patch: Partial<BrowserProfile>): Partial<BrowserProfile> {
  return JSON.parse(JSON.stringify(maskProfileSecrets(defaultProfile(patch)))) as Partial<BrowserProfile>;
}

test("a masked export imports without a mask in place of any secret", () => {
  const base = defaultProfile();
  const file = exported({
    proxy: { ...base.proxy, enabled: true, raw: "http://u:SEC@h.example:80", host: "h.example", port: "80", username: "u", password: "SEC" },
    runtime: { ...base.runtime, extraArgs: ["--proxy-server=http://u:SEC@h:1", "--auth-token=SEC", "--mute-audio"] },
    advanced: {
      launchOptionsJson: "",
      contextOptionsJson: JSON.stringify({
        extraHTTPHeaders: { Authorization: "SEC" },
        httpCredentials: { username: "u", password: "SEC" },
        storageState: { cookies: [{ name: "a", value: "SEC" }], origins: [] },
        acceptDownloads: true,
      }),
    },
  });
  assert.ok(JSON.stringify(file).includes("****"));

  const { profile, stripped } = stripMaskedSecrets(file);
  assert.equal(stripped, true);
  const stored = normalizeProfile(profile);
  assert.equal(JSON.stringify(stored).includes("****"), false);
  assert.equal(stored.proxy.enabled, true, "missing credentials must not become a direct connection");
  assert.equal(stored.proxy.password, "");
  assert.equal(buildProxyUrl(stored.proxy), "http://u:@h.example:80");
  assert.deepEqual(stored.runtime.extraArgs, ["--proxy-server=http://u@h:1", "--mute-audio"]);
  assert.deepEqual(JSON.parse(stored.advanced.contextOptionsJson), {
    extraHTTPHeaders: {}, storageState: { cookies: [], origins: [] }, acceptDownloads: true,
  });
});

test("a masked node loses its link and cannot launch until it is entered again", () => {
  const { profile, stripped } = stripMaskedSecrets(exported({
    proxy: { ...defaultProfile().proxy, enabled: true, scheme: "xray", shareLink: VLESS },
  }));
  assert.equal(stripped, true);
  const stored = normalizeProfile(profile);
  assert.equal(stored.proxy.shareLink, "");
  assert.equal(stored.proxy.enabled, true);
  assert.equal(buildProxyUrl(stored.proxy), undefined);
});

test("a proxy without credentials survives an export and an import unchanged", () => {
  const file = exported({ proxy: { ...defaultProfile().proxy, enabled: true, host: "1.2.3.4", port: "8080" } });
  assert.equal(file.proxy?.raw, "", "the label for 'no proxy' is not a proxy URL");
  const { profile, stripped } = stripMaskedSecrets(file);
  assert.equal(stripped, false);
  assert.equal(buildProxyUrl(normalizeProfile(profile).proxy), "http://1.2.3.4:8080");
});

test("an unsupported proxy scheme is refused by name", () => {
  for (const proxy of [{ scheme: "socks4", host: "h", port: "1" }, { raw: "socks4://h:1", host: "h", port: "1" }]) {
    assert.throws(() => assertImportableProfile({ name: "Script", proxy }), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROFILE_IMPORT_PROXY_SCHEME_UNSUPPORTED");
      assert.deepEqual((error as { params?: unknown }).params, { name: "Script", scheme: "socks4" });
      return true;
    });
  }
  assert.throws(() => assertImportableProfile(null), (error: unknown) => (error as { status?: number }).status === 400);
  assert.doesNotThrow(() => assertImportableProfile({ proxy: { scheme: "SOCKS5", raw: "" } }));
  assert.doesNotThrow(() => assertImportableProfile({ proxy: null }));
  assert.doesNotThrow(() => assertImportableProfile({ name: "No proxy" }));
});

test("a proxy given as plain text is refused instead of imported as a direct environment", () => {
  for (const proxy of ["http://user:pass@host:1080", ["http://host:1080"], true]) {
    assert.throws(
      () => assertImportableProfile({ name: "Script", proxy }),
      (error: unknown) => (error as { code?: string }).code === "PROFILE_IMPORT_INVALID",
    );
  }
});

test("writing masked settings back keeps the stored credentials", () => {
  const stored = { ...defaultProfile().proxy, enabled: true, raw: "http://u:SEC@h:8080", host: "h", port: "8080", username: "u", password: "SEC" };
  const masked = maskProfileSecrets(defaultProfile({ proxy: stored })).proxy;
  const kept = keepStoredProxySecrets(stored, { ...masked, bypass: "x" });
  assert.equal(kept.raw, stored.raw);
  assert.equal(kept.password, "SEC");
  assert.equal(kept.bypass, "x");
});
