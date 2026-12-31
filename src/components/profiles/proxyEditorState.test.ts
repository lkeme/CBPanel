import assert from "node:assert/strict";
import test from "node:test";

import { type BrowserProfile, type ProxySettings, defaultProfile } from "../../shared/profile";
import {
  proxyCheckResult,
  proxyCheckText,
  proxyUrlBlockReason,
  proxyUrlFieldError,
  proxyUrlFieldText,
  proxyUrlKey,
} from "./proxyEditorState";

const t = (key: string) => key;

function draftWith(proxy: Partial<ProxySettings> = {}, id = "profile-a"): BrowserProfile {
  const base = defaultProfile({ id });
  return { ...base, proxy: { ...base.proxy, enabled: true, scheme: "http", host: "10.0.0.2", port: "8080", ...proxy } };
}

test("an unreadable address blocks the draft while the proxy is on", () => {
  const draft = draftWith();
  const input = { key: proxyUrlKey(draft), text: "1.2.3.4:8080:user" };

  assert.equal(proxyUrlBlockReason(draft, input, t), "error.proxyUrlInvalid");
  assert.equal(proxyUrlFieldText(draft, input), "1.2.3.4:8080:user");
  const switchedOff = draftWith({ enabled: false });
  assert.equal(proxyUrlBlockReason(switchedOff, input, t), "");
  assert.equal(proxyUrlFieldError(switchedOff, input, t), "error.proxyUrlInvalid");
});

test("typed text ends with the proxy it was typed over", () => {
  const input = { key: proxyUrlKey(draftWith()), text: "nonsense" };

  for (const draft of [draftWith({ host: "10.0.0.3" }), draftWith({}, "profile-b"), draftWith({ scheme: "socks5" })]) {
    assert.equal(proxyUrlBlockReason(draft, input, t), "");
    assert.notEqual(proxyUrlFieldText(draft, input), "nonsense");
  }
});

test("a vendor line stays as typed and does not block", () => {
  const draft = draftWith({ raw: "http://user:pass@1.2.3.4:8080", host: "1.2.3.4", username: "user", password: "pass" });
  const input = { key: proxyUrlKey(draft), text: "1.2.3.4:8080:user:pass" };

  assert.equal(proxyUrlFieldText(draft, input), "1.2.3.4:8080:user:pass");
  assert.equal(proxyUrlBlockReason(draft, input, t), "");
  assert.equal(proxyUrlFieldText(draft, null), "http://user:pass@1.2.3.4:8080");
});

test("an exit check is shown only for the environment and proxy it measured", () => {
  const checked = draftWith();
  const result = proxyCheckResult(checked, "1.2.3.4 US");

  assert.equal(proxyCheckText(checked, result), "1.2.3.4 US");
  assert.equal(proxyCheckText({ ...checked, notes: "unrelated edit" }, result), "1.2.3.4 US");
  // A save writes the canonical URL next to the parts; the exit is still the one that was checked.
  assert.equal(proxyCheckText(draftWith({ raw: "http://10.0.0.2:8080" }), result), "1.2.3.4 US");
  assert.equal(proxyCheckText(draftWith({}, "profile-b"), result), "");
  assert.equal(proxyCheckText(draftWith({ host: "10.0.0.3" }), result), "");
  assert.equal(proxyCheckText(draftWith({ preProxyId: "front" }), result), "");
  assert.equal(proxyCheckText(null, result), "");
});
