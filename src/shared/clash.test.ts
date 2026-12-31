import assert from "node:assert/strict";
import test from "node:test";

import { clashYamlToShareLinks } from "./clash";
import { classifySubscriptionText, parseXrayShareLink } from "./xray";

const UUID = "b831381d-6324-4d53-ad4f-8cda48b30811";

// A provider URL contains "://", which used to defeat the YAML check and made the whole file parse
// line by line; the top-level `proxies:` key is what identifies it now.
const CLASH_YAML = `
mixed-port: 7890
proxy-providers:
  provider1:
    type: http
    url: https://example.com/sub?token=abc
    interval: 3600
proxies:
  - name: HK-01
    type: vmess
    server: hk.example.com
    port: 443
    uuid: ${UUID}
    alterId: 0
    cipher: auto
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: hk.example.com
    tls: true
    servername: hk.example.com
  - name: JP-02
    type: hysteria2
    server: jp.example.com
    port: 443
    password: secret
    sni: jp.example.com
    skip-cert-verify: true
    obfs: salamander
    obfs-password: obfs-secret
    up: "100 Mbps"
    down: "200 Mbps"
    ports: 20000-50000
  - name: TUIC-03
    type: tuic
    server: tuic.example.com
    port: 443
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - HK-01
      - JP-02
`;

test("a Clash YAML with provider URLs and rule text is still classified as YAML", () => {
  const classification = classifySubscriptionText(CLASH_YAML);
  assert.equal(classification.kind, "clash-yaml");
});

test("Clash proxies become share links the common parsers accept", () => {
  const result = clashYamlToShareLinks(CLASH_YAML);
  assert.equal(result.total, 3);
  assert.equal(result.providerCount, 1);
  assert.equal(result.links.length, 2);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].link, /clash:tuic:TUIC-03/);
  assert.match(result.failures[0].error, /tuic/);

  const vmess = parseXrayShareLink(result.links[0]);
  assert.equal(vmess.summary.protocol, "vmess");
  assert.equal(vmess.summary.network, "ws");
  assert.equal(vmess.summary.security, "tls");
  assert.equal(vmess.summary.remark, "HK-01");

  const hysteria = parseXrayShareLink(result.links[1]);
  assert.equal(hysteria.summary.protocol, "hysteria");
  assert.equal(hysteria.summary.remark, "JP-02");
  assert.equal(hysteria.outbound.streamSettings?.hysteriaSettings?.auth, "secret");
  assert.equal(hysteria.summary.insecureIgnored, true);
  assert.deepEqual(hysteria.outbound.streamSettings?.finalmask?.udp?.map((mask) => mask.type), ["salamander", "udphop"]);
  const quicParams = hysteria.outbound.streamSettings?.finalmask?.quicParams as Record<string, unknown>;
  assert.equal(quicParams.brutalUp, "100 Mbps");
  assert.equal(quicParams.brutalDown, "200 Mbps");
});

function convertOne(fields: Record<string, unknown>) {
  const result = clashYamlToShareLinks(JSON.stringify({ proxies: [{ name: "N", server: "h.example.com", port: 443, ...fields }] }));
  assert.deepEqual(result.failures, []);
  return parseXrayShareLink(result.links[0]);
}

test("skip-cert-verify and the certificate fingerprint survive for every TLS type", () => {
  const digest = "ba".repeat(32);
  const fingerprint = digest.toUpperCase().match(/../g)!.join(":");
  const types = [
    { type: "vmess", uuid: UUID, tls: true },
    { type: "vless", uuid: UUID, tls: true },
    { type: "trojan", password: "p" },
    { type: "hysteria2", password: "p" },
    { type: "http", tls: true },
  ];
  for (const fields of types) {
    const { unsupported, insecureIgnored } = convertOne({ ...fields, "skip-cert-verify": true }).summary;
    assert.deepEqual([unsupported, insecureIgnored], [undefined, true], fields.type);
    const pinned = convertOne({ ...fields, "skip-cert-verify": true, "client-fingerprint": "chrome", fingerprint });
    assert.equal(pinned.summary.insecureIgnored, undefined, fields.type);
    assert.equal(pinned.outbound.streamSettings?.tlsSettings?.pinnedPeerCertSha256, digest, fields.type);
    const pinOnly = convertOne({ ...fields, fingerprint });
    assert.equal(pinOnly.outbound.streamSettings?.tlsSettings?.fingerprint, undefined, "a certificate digest is not a ClientHello name");
    assert.equal(pinOnly.outbound.streamSettings?.tlsSettings?.pinnedPeerCertSha256, digest);
  }
  const plugin = { type: "ss", cipher: "aes-128-gcm", password: "p", plugin: "v2ray-plugin" };
  assert.equal(convertOne({ ...plugin, "plugin-opts": { mode: "websocket", tls: true, "skip-cert-verify": true } }).summary.insecureIgnored, true);
  assert.equal(convertOne({ ...plugin, "plugin-opts": { mode: "websocket", tls: true, "skip-cert-verify": true, fingerprint } }).summary.insecureIgnored, undefined);
});

test("VLESS encryption and gecko packet sizes survive the conversion", () => {
  const encryption = `mlkem768x25519plus.native.0rtt.${"A".repeat(43)}`;
  assert.equal(convertOne({ type: "vless", uuid: UUID, tls: true, encryption }).outbound.settings.encryption, encryption);
  assert.equal(convertOne({ type: "vless", uuid: UUID, tls: true, encryption: "" }).outbound.settings.encryption, "none");
  const gecko = convertOne({
    type: "hysteria2", password: "p", obfs: "gecko", "obfs-password": "o", "obfs-min-packet-size": 600, "obfs-max-packet-size": 1000,
  });
  assert.deepEqual(gecko.outbound.streamSettings?.finalmask?.udp, [{ type: "salamander", settings: { password: "o", packetSize: "600-1000" } }]);
});

test("IPv6 servers convert for every type", () => {
  for (const fields of [
    { type: "vmess", uuid: UUID },
    { type: "vless", uuid: UUID },
    { type: "trojan", password: "p" },
    { type: "ss", cipher: "aes-128-gcm", password: "p" },
    { type: "hysteria2", password: "p" },
    { type: "socks5", username: "u", password: "p" },
    { type: "http" },
  ]) {
    const node = convertOne({ ...fields, server: "2001:db8::1" });
    assert.equal(node.summary.address, "2001:db8::1", fields.type);
    assert.equal(node.summary.port, 443, fields.type);
  }
});

test("Clash network http is HTTP obfuscation over TCP, not HTTP/2", () => {
  const node = convertOne({ type: "vmess", uuid: UUID, network: "http", "http-opts": { path: ["/a", "/b"], headers: { Host: ["cdn.example.com"] } } });
  assert.equal(node.summary.network, "tcp");
  assert.equal(node.summary.unsupported, undefined);
  const header = node.outbound.streamSettings?.tcpSettings?.header as { type: string; request: { path: string[]; headers: { Host: string[] } } };
  assert.equal(header.type, "http");
  assert.deepEqual(header.request.path, ["/a"]);
  assert.deepEqual(header.request.headers.Host, ["cdn.example.com"]);
  assert.equal(convertOne({ type: "vmess", uuid: UUID, network: "h2", tls: true }).summary.unsupported, "transport-h2");
});

test("unquoted scalars that look like numbers keep their text", () => {
  const convert = (shortId: string, password: string) => clashYamlToShareLinks(`
proxies:
  - name: 007
    type: vless
    server: h.example.com
    port: 443
    uuid: ${UUID}
    tls: true
    reality-opts: { public-key: SbVKOEMjK0sIlbwg4akyBg5mL5KZwwB-ed4eEE7YnRc, short-id: ${shortId} }
  - name: ~
    type: trojan
    server: h.example.com
    port: 443
    password: ${password}
`).links.map((link) => parseXrayShareLink(link));
  for (const [shortId, password] of [["01234567", "0012345678901234567890"], ["12e45678", "1234567890123456789"], ["0", "1.50"]]) {
    const [reality, trojan] = convert(shortId, password);
    assert.equal(reality.outbound.streamSettings?.realitySettings?.shortId, shortId);
    assert.equal(reality.summary.remark, "007");
    assert.equal(trojan.outbound.settings.password, password);
    assert.equal(trojan.summary.remark, "trojan-2", "an empty name is still empty");
  }
});

test("a Clash document without proxies reports its providers instead of failing per line", () => {
  const result = clashYamlToShareLinks("proxy-providers:\n  a:\n    type: http\n    url: https://example.com/sub\n");
  assert.equal(result.total, 0);
  assert.equal(result.providerCount, 1);
  assert.deepEqual(result.links, []);
});
