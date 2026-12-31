import assert from "node:assert/strict";
import test from "node:test";
import { translate, type TranslationKey } from "../i18n";
import { createProfileSnapshot, defaultProfile, maskProfileSecrets, snapshotToMarkdown } from "./profile";
import { maskChromiumArg, maskSensitiveText } from "./secretMasking";

const SECRETS = ["sk-live", "sid=1", "cookie-value", "stored-token", "PW", "cert-key", "basic-pass"];

function profileWithSecrets() {
  const base = defaultProfile();
  return defaultProfile({
    runtime: {
      ...base.runtime,
      extraArgs: ["--proxy-server=http://u:PW@h.example:1", "--mute-audio", "--password-store=basic", "--fingerprint-portable-cookies"],
    },
    advanced: {
      launchOptionsJson: "",
      contextOptionsJson: JSON.stringify({
        extraHTTPHeaders: { Authorization: "Bearer sk-live", Cookie: "sid=1", "X-Custom": "sk-live" },
        storageState: {
          cookies: [{ name: "session", value: "cookie-value", domain: "example.com", path: "/" }],
          origins: [{ origin: "https://example.com", localStorage: [{ name: "auth", value: "stored-token" }] }],
        },
        httpCredentials: { username: "u", password: "basic-pass" },
        clientCertificates: [{ origin: "https://example.com", passphrase: "cert-key" }],
        baseURL: "https://u:PW@example.com/",
        acceptDownloads: true,
      }),
    },
  });
}

test("a masked export and a snapshot carry no header, cookie or argument secret", () => {
  const profile = profileWithSecrets();
  const masked = maskProfileSecrets(profile);
  const t = (key: TranslationKey, params?: Record<string, string | number>) => translate("zh-CN", key, params);
  const snapshot = createProfileSnapshot(profile, t, "zh-CN");
  for (const text of [JSON.stringify(masked), JSON.stringify(snapshot), snapshotToMarkdown(snapshot, t)]) {
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, secret);
  }

  assert.deepEqual(masked.runtime.extraArgs, [
    "--proxy-server=http://u:****@h.example:1", "--mute-audio", "--password-store=basic", "--fingerprint-portable-cookies",
  ]);
  const context = JSON.parse(masked.advanced.contextOptionsJson);
  assert.deepEqual(Object.keys(context.extraHTTPHeaders), ["Authorization", "Cookie", "X-Custom"], "names stay readable");
  assert.equal(context.storageState.cookies[0].name, "session");
  assert.equal(context.storageState.origins[0].origin, "https://example.com");
  assert.equal(context.acceptDownloads, true);
  // The stored profile is what a launch, a backup and a package read.
  assert.ok(profile.advanced.contextOptionsJson.includes("Bearer sk-live"));
  assert.ok(profile.runtime.extraArgs[0].includes("PW"));
});

test("arguments and unparsable JSON are masked by their text", () => {
  assert.equal(maskChromiumArg("--proxy-server=u:PW@h:1"), "--proxy-server=u:****@h:1");
  assert.equal(maskChromiumArg("--auth-token=abc"), "--auth-token=****");
  assert.equal(maskChromiumArg("--host-resolver-rules=MAP * 127.0.0.1:80"), "--host-resolver-rules=MAP * 127.0.0.1:80");
  assert.equal(maskChromiumArg("--window-size=1,2"), "--window-size=1,2");
  assert.equal(maskSensitiveText('{"Authorization": "Bearer a\\"b", "x": "http://u:PW@h/", }'), '{"Authorization": "****", "x": "http://u:****@h/", }');
});

test("masking a long unbroken value takes linear time", () => {
  const started = performance.now();
  assert.equal(maskSensitiveText("a".repeat(400_000)).length, 400_000);
  // The unbounded scheme needed over a minute for this length.
  assert.ok(performance.now() - started < 5_000);
  assert.equal(maskChromiumArg(`${"a".repeat(60)}://u:PW@h/`), `${"a".repeat(60)}://u:****@h/`);
});
