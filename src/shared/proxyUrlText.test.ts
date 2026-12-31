import assert from "node:assert/strict";
import test from "node:test";

import { buildProxyUrl, defaultProfile } from "./profile";
import { parseProxyUrlText } from "./proxyUrlText";

test("a proxy URL is read as before and stored verbatim", () => {
  assert.deepEqual(parseProxyUrlText("socks5://alice:secret@proxy.example.com:1080", "http"), {
    parts: { scheme: "socks5", host: "proxy.example.com", port: "1080", username: "alice", password: "secret" },
    raw: "socks5://alice:secret@proxy.example.com:1080",
  });
});

test("a vendor host:port:user:pass line becomes a usable proxy on the chosen protocol", () => {
  const parsed = parseProxyUrlText(" 1.2.3.4:8080:user:p%4@ss ", "socks5");

  assert.deepEqual(parsed?.parts, { scheme: "socks5", host: "1.2.3.4", port: "8080", username: "user", password: "p%4@ss" });
  const base = defaultProfile().proxy;
  // The stored raw text is what the launch reads back, so it has to survive its URL parser.
  assert.equal(
    buildProxyUrl({ ...base, ...parsed!.parts, enabled: true, raw: parsed!.raw }),
    "socks5://user:p%254%40ss@1.2.3.4:8080",
  );
});

test("a vendor line may name its protocol, and never yields a node", () => {
  assert.equal(parseProxyUrlText("https://proxy.example.com:8443:user:pass", "http")?.parts.scheme, "https");
  assert.equal(parseProxyUrlText("1.2.3.4:8080:user:pass", "xray")?.parts.scheme, "http");
  assert.equal(parseProxyUrlText("xray://1.2.3.4:8080:user:pass", "http"), undefined);
});

test("lines that only resemble the vendor form are rejected", () => {
  for (const value of [
    "",
    "1.2.3.4:8080:user",
    "1.2.3.4:8080:user:",
    "1.2.3.4:99999:user:pass",
    "1.2.3.4:port:user:pass",
    "user:1234:1.2.3.4:8080",
    "2001:470:1:2",
    "ftp://1.2.3.4:21:user:pass",
  ]) {
    assert.equal(parseProxyUrlText(value, "http"), undefined, value);
  }
});
