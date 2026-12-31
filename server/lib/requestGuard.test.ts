import assert from "node:assert/strict";
import test from "node:test";

import { parseAllowedHosts, rejectApiRequest } from "./requestGuard";

const HOST = "REQUEST_HOST_NOT_ALLOWED";
const ORIGIN = "REQUEST_ORIGIN_NOT_ALLOWED";

test("local names, IP addresses and any port are accepted without an Origin", () => {
  for (const host of ["localhost:4173", "LOCALHOST:4173", "127.0.0.1:4173", "127.0.0.1", "[::1]:9000", "panel.localhost:4173", "192.168.1.20:8080"]) {
    assert.equal(rejectApiRequest({ host }), undefined, host);
    assert.equal(rejectApiRequest({ host, origin: `http://${host}`, secFetchSite: "same-origin" }), undefined, host);
    assert.equal(rejectApiRequest({ host, secFetchSite: "none" }), undefined, host);
  }
});

test("a rebound or malformed Host is refused even though Origin matches it", () => {
  for (const host of [undefined, "", "evil.example:4173", "localhost.evil.example:4173", "127.0.0.1.evil.example", "evil.example#localhost", "a b"]) {
    assert.equal(rejectApiRequest({ host, origin: `http://${host}` }), HOST, String(host));
  }
});

test("requests started by another site are refused", () => {
  const host = "127.0.0.1:4173";
  for (const origin of ["https://evil.example", "null", "", "http://192.168.1.9:4173", "chrome-extension://abc", "tauri://localhost"]) {
    assert.equal(rejectApiRequest({ host, origin }), ORIGIN, origin);
  }
  // No Origin, but the browser names the initiator: an <img> or a cross-site link.
  assert.equal(rejectApiRequest({ host, secFetchSite: "cross-site" }), ORIGIN);
  assert.equal(rejectApiRequest({ host, secFetchSite: "same-site" }), ORIGIN);
});

test("a local dev proxy is accepted, another local page calling the panel directly is not", () => {
  const host = "127.0.0.1:4173";
  const origin = "http://127.0.0.1:5173";
  assert.equal(rejectApiRequest({ host, origin, secFetchSite: "same-origin" }), undefined);
  assert.equal(rejectApiRequest({ host, origin }), undefined);
  assert.equal(rejectApiRequest({ host, origin, secFetchSite: "same-site" }), ORIGIN);
  assert.equal(rejectApiRequest({ host, origin: "http://localhost:3000", secFetchSite: "cross-site" }), ORIGIN);
});

test("configured hosts work directly and behind a proxy that rewrites Host", () => {
  const allowedHosts = parseAllowedHosts(" Panel.Example, https://second.example:8443 ,,");
  assert.deepEqual(allowedHosts, ["panel.example", "second.example"]);
  assert.equal(rejectApiRequest({ host: "panel.example:4173", origin: "http://panel.example:4173" }, { allowedHosts }), undefined);
  assert.equal(rejectApiRequest({ host: "second.example", origin: "https://second.example" }, { allowedHosts }), undefined);
  assert.equal(rejectApiRequest({ host: "127.0.0.1:4173", origin: "https://panel.example" }, { allowedHosts }), undefined);
  assert.equal(rejectApiRequest({ host: "other.example" }, { allowedHosts }), HOST);
  assert.equal(rejectApiRequest({ host: "panel.example", origin: "https://evil.example" }, { allowedHosts }), ORIGIN);
  assert.deepEqual(parseAllowedHosts(undefined), []);
  assert.throws(() => parseAllowedHosts("a b"), /CBPANEL_ALLOWED_HOSTS/);
});

test("a trusted origin is accepted, but not through a foreign Host", () => {
  const isTrustedOrigin = (origin: string) => origin === "tauri://localhost";
  assert.equal(rejectApiRequest({ host: "127.0.0.1:5000", origin: "tauri://localhost", secFetchSite: "cross-site" }, { isTrustedOrigin }), undefined);
  assert.equal(rejectApiRequest({ host: "evil.example:5000", origin: "tauri://localhost" }, { isTrustedOrigin }), HOST);
});
