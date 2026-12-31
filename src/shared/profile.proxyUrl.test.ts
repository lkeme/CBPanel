import assert from "node:assert/strict";
import test from "node:test";
import {
  type ProxySettings,
  buildLaunchPreview,
  buildProxyOption,
  buildProxyUrl,
  defaultProfile,
  maskProxyUrl,
  parseProxyUrlInput,
  preflightProfile,
  proxyUrlFromParts,
} from "./profile";

function proxy(patch: Partial<ProxySettings>): ProxySettings {
  return { ...defaultProfile().proxy, enabled: true, ...patch };
}

test("a proxy on its scheme's default port is a complete proxy", () => {
  assert.deepEqual(parseProxyUrlInput("http://u:p@p.example.test:80"), {
    scheme: "http", host: "p.example.test", port: "80", username: "u", password: "p",
  });
  assert.equal(parseProxyUrlInput("p.example.test:80")?.port, "80");
  assert.equal(parseProxyUrlInput("https://p.example.test:443/")?.port, "443");
  assert.equal(parseProxyUrlInput("http://[2001:db8::1]:80")?.port, "80");

  // What the editor stores when host and port are typed into their own fields.
  const parts = { scheme: "https" as const, host: "p.example.test", port: "443", username: "u", password: "p" };
  const typed = proxy({ ...parts, raw: proxyUrlFromParts(parts) });
  assert.equal(buildProxyUrl(typed), "https://u:p@p.example.test:443");
  assert.doesNotThrow(() => buildLaunchPreview(defaultProfile({ proxy: typed })));

  // A library proxy has no raw URL; it used to lose its bypass list on these ports.
  assert.deepEqual(buildProxyOption(proxy({ host: "p.example.test", port: "80", bypass: "localhost" })), {
    server: "http://p.example.test:80", bypass: "localhost",
  });
});

test("a URL that names no port stays incomplete", () => {
  for (const value of ["http://p.example.test", "https://u:443@p.example.test", "p.example.test", "http://p.example.test:", "http://[2001:db8::80]", "http://p.example.test/x:80"]) {
    assert.equal(parseProxyUrlInput(value), undefined, value);
  }
});

test("a masked URL keeps the default port", () => {
  assert.equal(maskProxyUrl("http://u:p@p.example.test:80"), "http://u:****@p.example.test:80");
  assert.equal(maskProxyUrl("https://p.example.test:443"), "https://p.example.test:443");
  assert.equal(maskProxyUrl("socks5://u:p@[2001:db8::1]:1080"), "socks5://u:****@[2001:db8::1]:1080");
});

test("an IPv6 address stored without brackets still makes a valid proxy URL", () => {
  const settings = proxy({ scheme: "socks5", host: "2001:db8::1", port: "1080", username: "u", password: "p" });
  const url = buildProxyUrl(settings);
  assert.equal(url, "socks5://u:p@[2001:db8::1]:1080");
  assert.doesNotThrow(() => new URL(url!));
  assert.equal((buildProxyOption(settings) as { server: string }).server, "socks5://[2001:db8::1]:1080");
  assert.equal(proxyUrlFromParts({ ...settings, host: "[2001:db8::1]" }), url, "brackets are not doubled");
});

test("preflight fails a proxy whose address makes no valid URL", () => {
  const report = preflightProfile(defaultProfile({ proxy: proxy({ host: "not a host", port: "8080" }) }));
  assert.equal(report.items.find((item) => item.id === "proxy-config")?.severity, "fail");
  assert.equal(report.ok, false);
});
