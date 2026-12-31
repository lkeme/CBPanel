/**
 * The Xray "universal network engine": everything CBPanel needs to turn a share link
 * (vmess:// vless:// trojan:// ss:// socks:// http://) into an Xray-core outbound, and to turn one
 * or two outbounds into a complete Xray config that exposes a local SOCKS5 inbound for CloakBrowser.
 *
 * Pure and isomorphic on purpose: the panel parses links for previews and validation in the
 * browser, the server parses the very same links when it writes the config a launch runs on, and
 * the two must never disagree. Nothing here touches the filesystem, a process or a socket — that is
 * server/services/xrayService.ts.
 *
 * Adapted from GeekezBrowser's utils.js, rewritten with types, stricter validation and the
 * transports/securities Xray-core supports today (REALITY, XHTTP, gRPC, mKCP, WebSocket,
 * HTTPUpgrade). Links that need a transport Xray-core has removed (H2, QUIC) still parse, so stored
 * entries keep loading, but carry `summary.unsupported` and are never started. `allowInsecure` is gone
 * too, but a node that asks for it runs with normal certificate verification and `summary.insecureIgnored`.
 */

export type XrayProtocol = "vmess" | "vless" | "trojan" | "shadowsocks" | "hysteria" | "socks" | "http";
export type XrayNetwork = "tcp" | "ws" | "grpc" | "h2" | "kcp" | "quic" | "xhttp" | "httpupgrade" | "hysteria";
export type XraySecurity = "none" | "tls" | "reality";
export type XrayLogLevel = "none" | "error" | "warning" | "info" | "debug";

/**
 * How the outbound that dials the remote node resolves its address. Maps onto Xray's
 * `sockopt.domainStrategy`; "auto" leaves it to the OS resolver, which is dual-stack by default.
 */
export type XrayIpStrategy = "auto" | "ipv4-first" | "ipv6-first" | "ipv4-only" | "ipv6-only";

/** The uTLS ClientHello a TLS/REALITY node connection imitates. "auto" follows the profile's fingerprint brand. */
export type XrayUtlsFingerprint =
  | "auto"
  | "chrome"
  | "firefox"
  | "safari"
  | "edge"
  | "ios"
  | "android"
  | "qq"
  | "360"
  | "hellorandomizednoalpn"
  | "random"
  | "randomized";

/** A per-proxy uTLS choice: a concrete fingerprint, or "" to inherit the global setting. */
export type XrayUtlsPreference = XrayUtlsFingerprint | "";

export const XRAY_PROTOCOLS: readonly XrayProtocol[] = ["vmess", "vless", "trojan", "shadowsocks", "hysteria", "socks", "http"];
export const XRAY_IP_STRATEGIES: readonly XrayIpStrategy[] = ["auto", "ipv4-first", "ipv6-first", "ipv4-only", "ipv6-only"];
export const XRAY_UTLS_FINGERPRINTS: readonly XrayUtlsFingerprint[] = [
  "auto",
  "chrome",
  "firefox",
  "safari",
  "edge",
  "ios",
  "android",
  "qq",
  "360",
  "hellorandomizednoalpn",
  "random",
  "randomized",
];
/** `""` first, so a picker can offer "inherit the global setting" ahead of the concrete values. */
export const XRAY_UTLS_PREFERENCES: readonly XrayUtlsPreference[] = ["", ...XRAY_UTLS_FINGERPRINTS];
export const XRAY_LOG_LEVELS: readonly XrayLogLevel[] = ["none", "error", "warning", "info", "debug"];
export const XRAY_MAIN_OUTBOUND_TAG = "proxy-main";
export const XRAY_PRE_OUTBOUND_TAG = "proxy-pre";
export const XRAY_INBOUND_TAG = "socks-in";

export interface XrayTlsSettings {
  serverName?: string;
  fingerprint?: string;
  alpn?: string[];
  /**
   * Comma-separated hexadecimal SHA-256 certificate fingerprints (`pcs`, `pinSHA256`). With
   * `verifyPeerCertByName` this replaces `allowInsecure`, which Xray-core refuses to load.
   */
  pinnedPeerCertSha256?: string;
  /** Comma-separated names the certificate is verified against instead of the SNI (`vcn`). */
  verifyPeerCertByName?: string;
  /** Base64 ECH config list (`ech`). */
  echConfigList?: string;
}

export interface XrayRealitySettings {
  show: false;
  serverName: string;
  fingerprint?: string;
  publicKey: string;
  shortId: string;
  spiderX: string;
  /** ML-DSA-65 verification key (`pqv`). */
  mldsa65Verify?: string;
}

/** Hysteria2 runs over QUIC and carries its own settings in the stream, not in the outbound. */
export interface XrayHysteriaSettings {
  version: 2;
  auth?: string;
  udpIdleTimeout?: number;
}

/** FinalMask layers: Salamander obfuscation, port hopping and QUIC tuning for Hysteria2, header and seed for mKCP. */
export interface XrayFinalMask {
  udp?: Array<{ type: string; settings: Record<string, unknown> }>;
  quicParams?: Record<string, unknown>;
}

export interface XrayStreamSettings {
  network: XrayNetwork;
  security: XraySecurity;
  tlsSettings?: XrayTlsSettings;
  realitySettings?: XrayRealitySettings;
  tcpSettings?: Record<string, unknown>;
  wsSettings?: Record<string, unknown>;
  grpcSettings?: Record<string, unknown>;
  httpSettings?: Record<string, unknown>;
  kcpSettings?: Record<string, unknown>;
  quicSettings?: Record<string, unknown>;
  xhttpSettings?: Record<string, unknown>;
  httpupgradeSettings?: Record<string, unknown>;
  hysteriaSettings?: XrayHysteriaSettings;
  finalmask?: XrayFinalMask;
  sockopt?: { domainStrategy?: string; dialerProxy?: string };
}

export interface XrayOutbound {
  tag: string;
  protocol: XrayProtocol;
  /** Xray-core expects one endpoint and its credentials directly in the outbound settings. */
  settings: {
    address: string;
    port: number;
    id?: string;
    encryption?: string;
    flow?: string;
    security?: string;
    password?: string;
    method?: string;
    uot?: boolean;
    user?: string;
    pass?: string;
    version?: 2;
  };
  streamSettings?: XrayStreamSettings;
}

/** Why the engine cannot run a node that otherwise parses. */
export type XrayUnsupportedReason = "transport-h2" | "transport-quic";

const XRAY_UNSUPPORTED_MESSAGES: Record<XrayUnsupportedReason, string> = {
  "transport-h2": "节点使用 HTTP/2（h2）传输，但 Xray-core 已移除该传输；请改用 XHTTP 等其他传输的节点。",
  "transport-quic": "节点使用 QUIC 传输，但 Xray-core 已移除该传输；请改用 XHTTP 等其他传输的节点。",
};

/** The `xray.insecureIgnored` text for the session log. */
export const XRAY_INSECURE_IGNORED_MESSAGE =
  "节点要求跳过证书校验（allowInsecure），但 Xray-core 已移除该功能：证书仍会正常校验，不会跳过。自签名证书的服务器需要在链接中提供证书指纹（pcs、pinSHA256 或 Clash fingerprint）。";
/** What to say when the engine then refuses the certificate of such a node. */
export const XRAY_CERTIFICATE_FAILURE_MESSAGE =
  "服务器证书未通过校验。节点要求跳过证书校验，但 Xray-core 已移除该功能；自签名证书的服务器需要在链接中提供证书指纹（pcs、pinSHA256 或 Clash fingerprint）。";

/** Everything about a node that is safe to show and search without leaking a credential. */
export interface XrayNodeSummary {
  protocol: XrayProtocol;
  address: string;
  port: number;
  network: XrayNetwork;
  security: XraySecurity;
  remark: string;
  /** One-line transport detail such as "ws /path" or "reality sni.example.com". */
  transportDetail?: string;
  warnings: string[];
  /** Set when the node needs a transport the engine has removed; it must not be started as something else. */
  unsupported?: XrayUnsupportedReason;
  /** The node asks to skip certificate verification and has no pin: it runs, but the certificate is verified. */
  insecureIgnored?: boolean;
}

export interface ParsedXrayShareLink {
  outbound: XrayOutbound;
  summary: XrayNodeSummary;
}

export type XrayShareLinkErrorCode =
  | "EMPTY"
  | "UNSUPPORTED_PROTOCOL"
  | "MALFORMED"
  | "INVALID_ADDRESS"
  | "INVALID_PORT"
  | "UNSUPPORTED_TRANSPORT";

export class XrayShareLinkError extends Error {
  readonly code: XrayShareLinkErrorCode;

  constructor(code: XrayShareLinkErrorCode, message: string) {
    super(message);
    this.name = "XrayShareLinkError";
    this.code = code;
  }
}

/** The proxy fields the engine reads. Structural so the panel's ProxySettings and ProxyEntity both fit. */
export interface XrayUpstreamProxy {
  scheme: "http" | "https" | "socks5" | "xray";
  host: string;
  port: string;
  username: string;
  password: string;
  shareLink: string;
}

export interface XrayConfigOptions {
  localPort: number;
  listen?: string;
  main: XrayOutbound;
  /** The front proxy of a `[local] -> [pre] -> [main] -> [target]` chain. */
  pre?: XrayOutbound;
  ipStrategy?: XrayIpStrategy;
  /**
   * The uTLS ClientHello to apply per outbound, resolved by the caller. Applied to every TLS/REALITY
   * stream whose link did not pin its own `fp`.
   */
  utlsFingerprint?: { main?: string; pre?: string };
  logLevel?: XrayLogLevel;
  udp?: boolean;
}

export interface XrayConfig {
  log: { loglevel: XrayLogLevel; access?: "none" };
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<XrayOutbound | Record<string, unknown>>;
  routing: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// Share link parsing
// ---------------------------------------------------------------------------------------------

export function detectXrayShareLinkProtocol(link: string): XrayProtocol | undefined {
  const value = link.trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower.startsWith("vmess://")) return "vmess";
  if (lower.startsWith("vless://")) return "vless";
  if (lower.startsWith("trojan://")) return "trojan";
  if (lower.startsWith("ss://")) return "shadowsocks";
  if (lower.startsWith("hysteria2://") || lower.startsWith("hy2://")) return "hysteria";
  if (/^socks5h?:\/\//.test(lower) || lower.startsWith("socks://")) return "socks";
  if (lower.startsWith("http://") || lower.startsWith("https://")) return "http";
  // host:port, host:port:user:pass — the colon form proxy vendors hand out. Anything with the right
  // head is claimed here so the parser, not the detector, reports a wrong number of parts.
  if (!value.includes("://") && /^[^\s:/]+:\d{1,5}(?::[^\s:]*)*$/.test(value)) return "socks";
  return undefined;
}

export function parseXrayShareLink(link: string, tag = XRAY_MAIN_OUTBOUND_TAG): ParsedXrayShareLink {
  const value = link.trim();
  if (!value) throw new XrayShareLinkError("EMPTY", "分享链接不能为空");
  const protocol = detectXrayShareLinkProtocol(value);
  if (!protocol) {
    throw new XrayShareLinkError(
      "UNSUPPORTED_PROTOCOL",
      "不支持的分享链接；支持 vmess://、vless://、trojan://、ss://、hysteria2://（hy2://）、socks://、http:// 以及 host:port[:user:pass]。",
    );
  }
  switch (protocol) {
    case "vmess":
      return parseVmess(value, tag);
    case "vless":
      return parseVless(value, tag);
    case "trojan":
      return parseTrojan(value, tag);
    case "shadowsocks":
      return parseShadowsocks(value, tag);
    case "hysteria":
      return parseHysteria2(value, tag);
    case "socks":
      return value.includes("://") ? parseSocksUrl(value, tag) : parseHostPortCredentials(value, tag);
    case "http":
      return parseHttpUrl(value, tag);
  }
}

export function tryParseXrayShareLink(link: string, tag = XRAY_MAIN_OUTBOUND_TAG): ParsedXrayShareLink | undefined {
  try {
    return parseXrayShareLink(link, tag);
  } catch {
    return undefined;
  }
}

/** The remark a link carries (`ps` for VMess, the `#fragment` elsewhere), or "". */
export function xrayShareLinkRemark(link: string): string {
  const value = link.trim();
  if (!value) return "";
  try {
    if (value.toLowerCase().startsWith("vmess://")) {
      const payload = readVmessPayload(value);
      return payload.kind === "json" ? stringField(payload.json.ps) : payload.remark;
    }
    const hash = value.indexOf("#");
    if (hash === -1) return "";
    return safeDecodeUriComponent(value.slice(hash + 1)).trim();
  } catch {
    return "";
  }
}

/**
 * Splits pasted text or a subscription body into candidate links. A body without any `://` that
 * looks like base64 is decoded first, which is how every subscription provider ships its list.
 */
export function extractXrayShareLinks(text: string): string[] {
  return classifySubscriptionText(text).links;
}

export type SubscriptionTextKind = "links" | "html" | "clash-yaml" | "json" | "empty";

export interface SubscriptionTextClassification {
  kind: SubscriptionTextKind;
  /** Candidate link lines; empty unless `kind` is "links". */
  links: string[];
  decodedFromBase64: boolean;
}

/**
 * What a subscription body actually is, decided before any line is parsed as a link. A provider
 * that answers with its login page, a Clash YAML or a sing-box JSON produces hundreds of "not a
 * link" failures if each line is judged on its own; naming the format once is the useful answer.
 */
export function classifySubscriptionText(text: string): SubscriptionTextClassification {
  let content = text.trim();
  let decodedFromBase64 = false;
  if (!content) return { kind: "empty", links: [], decodedFromBase64 };
  if (!content.includes("://") && looksLikeBase64(content.replace(/\s+/g, ""))) {
    try {
      const decoded = decodeBase64Content(content).trim();
      // Plain words are valid base64 alphabet too ("line one is not a node" decodes to bytes), so the
      // decode only counts when what came out reads as text.
      if (isMostlyPrintableText(decoded)) {
        content = decoded;
        decodedFromBase64 = true;
      }
    } catch {
      // Not base64 after all; judge the raw text.
    }
  }
  const head = content.slice(0, 600).toLowerCase();
  if (/^<!doctype\s+html|^<html[\s>]|<head[\s>]|<body[\s>]|^<\?xml/.test(head)) {
    return { kind: "html", links: [], decodedFromBase64 };
  }
  if (/^[[{]/.test(content)) {
    try {
      JSON.parse(content);
      return { kind: "json", links: [], decodedFromBase64 };
    } catch {
      // Not JSON; keep going.
    }
  }
  // A Clash/mihomo file is recognised by its top-level keys, not by the absence of "://": a
  // `proxy-providers` entry carries a provider URL, and that used to make the whole YAML fall
  // through to the line parser, which then reported thousands of unusable "links".
  if (/^(?:proxies|proxy-groups|proxy-providers|proxy-provider|rule-providers|sub-rules|rules|mixed-port|port|socks-port|redir-port|tproxy-port|allow-lan|bind-address|mode|log-level|ipv6|dns|tun|sniffer|profile|external-controller|secret|hosts|listeners)\s*:/m.test(content)) {
    return { kind: "clash-yaml", links: [], decodedFromBase64 };
  }
  const links = content
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("//"));
  return { kind: links.length ? "links" : "empty", links, decodedFromBase64 };
}

/** `insecure=1` / `allowInsecure=1`: the node asks for certificate verification to be skipped. */
function asksToSkipCertVerification(params: Iterable<[string, unknown]>): boolean {
  for (const [key, value] of params) {
    const name = key.toLowerCase().replace(/[^a-z]/g, "");
    if ((name === "insecure" || name === "allowinsecure" || name === "skipcertverify") && isTruthyParam(String(value ?? ""))) return true;
  }
  return false;
}

export function xrayUnsupportedMessage(reason: XrayUnsupportedReason): string {
  return XRAY_UNSUPPORTED_MESSAGES[reason];
}

/** Why the engine cannot run this proxy, or undefined when it can (or when the link does not parse at all). */
export function xrayUnsupportedReason(proxy: Pick<XrayUpstreamProxy, "scheme" | "shareLink">): XrayUnsupportedReason | undefined {
  return proxy.scheme === "xray" ? tryParseXrayShareLink(proxy.shareLink)?.summary.unsupported : undefined;
}

/** Whether this node asks for a skipped certificate verification it will not get. */
export function xrayInsecureIgnored(proxy: Pick<XrayUpstreamProxy, "scheme" | "shareLink">): boolean {
  return proxy.scheme === "xray" && tryParseXrayShareLink(proxy.shareLink)?.summary.insecureIgnored === true;
}

/** `protocol://****@host:port#remark` — enough to recognise a node, nothing that authenticates to it. */
export function maskXrayShareLink(link: string): string {
  const value = link.trim();
  if (!value) return "";
  if (isMaskedXrayShareLink(value)) return value;
  const parsed = tryParseXrayShareLink(value);
  if (!parsed) return "****";
  const { protocol, address, port, remark } = parsed.summary;
  // The protocol name the node was written with, not the Xray outbound name it maps onto.
  const scheme = protocol === "hysteria" ? "hysteria2" : protocol;
  const fragment = remark ? `#${encodeURIComponent(remark)}` : "";
  return `${scheme}://****@${formatAddress(address)}:${port}${fragment}`;
}

export function isMaskedXrayShareLink(link: string): boolean {
  return /^[a-z0-9]+:\/\/\*\*\*\*@/i.test(link.trim()) || link.trim() === "****";
}

export function describeXrayNode(summary: Pick<XrayNodeSummary, "protocol" | "network" | "security" | "transportDetail">): string {
  return `${summary.protocol} · ${describeXrayTransport(summary)}`;
}

/** The node's transport without its protocol, for rows that already show the protocol as a badge. */
export function describeXrayTransport(
  summary: Pick<XrayNodeSummary, "network" | "security" | "transportDetail">,
): string {
  const transport = summary.security === "none" ? summary.network : `${summary.network}+${summary.security}`;
  return summary.transportDetail ? `${transport} · ${summary.transportDetail}` : transport;
}

// ---------------------------------------------------------------------------------------------
// Outbounds from the panel's own proxy model
// ---------------------------------------------------------------------------------------------

/**
 * The outbound for whatever proxy the panel stored: a share link when the scheme is `xray`, and a
 * plain socks/http outbound for the native schemes so they can sit behind a front proxy too.
 */
export function xrayOutboundFromProxy(proxy: XrayUpstreamProxy, tag = XRAY_MAIN_OUTBOUND_TAG): ParsedXrayShareLink {
  if (proxy.scheme === "xray") return parseXrayShareLink(proxy.shareLink, tag);
  const address = normalizeAddress(proxy.host);
  const port = parsePort(proxy.port);
  const user = proxy.username.trim();
  const settings = { address, port, ...(user || proxy.password ? { user, pass: proxy.password } : {}) };
  if (proxy.scheme === "socks5") {
    return {
      outbound: { tag, protocol: "socks", settings },
      summary: { protocol: "socks", address, port, network: "tcp", security: "none", remark: "", warnings: [] },
    };
  }
  const security: XraySecurity = proxy.scheme === "https" ? "tls" : "none";
  const outbound: XrayOutbound = { tag, protocol: "http", settings };
  if (security === "tls") {
    outbound.streamSettings = { network: "tcp", security, tlsSettings: { serverName: address } };
  }
  return {
    outbound,
    summary: { protocol: "http", address, port, network: "tcp", security, remark: "", warnings: [] },
  };
}

// ---------------------------------------------------------------------------------------------
// Config generation
// ---------------------------------------------------------------------------------------------

/**
 * `auto` follows the browser persona where one is known. The only signal fed in today is a brand
 * string from a caller that has one; profiles no longer carry `--fingerprint-brand` (upstream stopped
 * documenting it), so a panel launch resolves to `chrome`.
 */
export function deriveUtlsFingerprint(
  preference: XrayUtlsFingerprint,
  fingerprint: { brand?: string } = {},
): string {
  if (preference !== "auto") return preference;
  const brand = (fingerprint.brand ?? "").toLowerCase();
  if (brand.includes("edge")) return "edge";
  if (brand.includes("firefox")) return "firefox";
  if (brand.includes("safari")) return "safari";
  return "chrome";
}

export function sockoptDomainStrategy(strategy: XrayIpStrategy | undefined): string | undefined {
  switch (strategy) {
    case "ipv4-first":
      return "UseIPv4v6";
    case "ipv6-first":
      return "UseIPv6v4";
    case "ipv4-only":
      return "UseIPv4";
    case "ipv6-only":
      return "UseIPv6";
    default:
      return undefined;
  }
}

/**
 * One SOCKS5 inbound on the loopback, everything routed to the main outbound. When a front proxy is
 * given, the main outbound dials through it at the transport layer, so REALITY/WS/gRPC on the main
 * node keep working behind the chain — the layout v2rayN uses for its 前置代理.
 */
export function buildXrayConfig(options: XrayConfigOptions): XrayConfig {
  const listen = options.listen ?? "127.0.0.1";
  const main = cloneOutbound(options.main, XRAY_MAIN_OUTBOUND_TAG);
  const pre = options.pre ? cloneOutbound(options.pre, XRAY_PRE_OUTBOUND_TAG) : undefined;
  const domainStrategy = sockoptDomainStrategy(options.ipStrategy);

  // Each outbound can carry its own ClientHello: the main node and the front proxy are separate
  // TLS/REALITY hops, and a node's link may already pin one.
  applyUtlsFingerprint(main, options.utlsFingerprint?.main);
  if (pre) applyUtlsFingerprint(pre, options.utlsFingerprint?.pre);
  // The dialing outbound is the one that resolves a hostname locally: with a chain that is the
  // front proxy, since the main node's address travels to the front proxy as a name.
  if (domainStrategy) applySocketOptions(pre ?? main, { domainStrategy });
  if (pre) {
    applySocketOptions(main, { dialerProxy: pre.tag });
    dropPortHopping(main);
  }

  const outbounds: XrayConfig["outbounds"] = [main];
  if (pre) outbounds.push(pre);
  outbounds.push(
    {
      tag: "direct",
      protocol: "freedom",
      settings: domainStrategy ? { domainStrategy } : {},
    },
    { tag: "block", protocol: "blackhole", settings: {} },
  );

  const loglevel = options.logLevel ?? "warning";

  return {
    // Without `access` Xray prints every destination host, whatever the level. Only someone who asked
    // for a detailed log gets that; anyone else would be keeping a browsing history by accident.
    log: { loglevel, ...(loglevel === "info" || loglevel === "debug" ? {} : { access: "none" as const }) },
    inbounds: [
      {
        tag: XRAY_INBOUND_TAG,
        listen,
        port: options.localPort,
        protocol: "socks",
        settings: { auth: "noauth", udp: options.udp ?? true },
        sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: false },
      },
    ],
    outbounds,
    routing: {
      domainStrategy: "AsIs",
      rules: [{ type: "field", inboundTag: [XRAY_INBOUND_TAG], outboundTag: main.tag }],
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Protocol parsers
// ---------------------------------------------------------------------------------------------

type TransportParams = {
  network?: string;
  security?: string;
  host?: string;
  path?: string;
  serviceName?: string;
  mode?: string;
  headerType?: string;
  seed?: string;
  quicSecurity?: string;
  quicKey?: string;
  sni?: string;
  fingerprint?: string;
  alpn?: string;
  publicKey?: string;
  shortId?: string;
  spiderX?: string;
  mldsa65Verify?: string;
  authority?: string;
  mtu?: string;
  xhttpExtra?: string;
  certificatePins?: string;
  verifyNames?: string;
  ech?: string;
  allowInsecure?: boolean;
};

/** What a stream could not express exactly: notes for the operator, and a reason the engine cannot run it at all. */
type StreamNotes = { warnings: string[]; unsupported?: XrayUnsupportedReason; insecureIgnored?: boolean };

type VmessPayload =
  | { kind: "json"; json: Record<string, unknown> }
  | { kind: "legacy"; security: string; id: string; address: string; port: string; remark: string; params: URLSearchParams };

function readVmessPayload(link: string): VmessPayload {
  const body = link.slice("vmess://".length);
  const query = body.indexOf("?");
  const encoded = (query === -1 ? body : body.slice(0, query)).split("#")[0] ?? "";
  const decoded = decodeBase64OrThrow(encoded, "vmess 链接不是有效的 base64 JSON");
  try {
    const json = JSON.parse(decoded) as unknown;
    if (json && typeof json === "object" && !Array.isArray(json)) return { kind: "json", json: json as Record<string, unknown> };
  } catch {
    // Shadowrocket style: base64(security:uuid@host:port)?remarks=...
  }
  const match = decoded.match(/^([^:]+):([^@]+)@(.+):(\d+)$/);
  if (!match) throw new XrayShareLinkError("MALFORMED", "vmess 链接不是有效的 base64 JSON");
  const params = query === -1 ? new URLSearchParams() : new URLSearchParams(body.slice(query + 1).split("#")[0]);
  return {
    kind: "legacy",
    security: match[1],
    id: match[2],
    address: match[3],
    port: match[4],
    remark: safeDecodeUriComponent(params.get("remarks") ?? params.get("remark") ?? ""),
    params,
  };
}

function parseVmess(link: string, tag: string): ParsedXrayShareLink {
  const payload = readVmessPayload(link);
  if (payload.kind === "legacy") {
    const address = normalizeAddress(payload.address);
    const port = parsePort(payload.port);
    const notes: StreamNotes = { warnings: [] };
    const stream = buildStreamSettings({
      network: payload.params.get("obfs") === "websocket" ? "ws" : "tcp",
      security: isTruthyParam(payload.params.get("tls")) ? "tls" : "none",
      host: payload.params.get("obfsParam") ?? payload.params.get("peer") ?? undefined,
      path: payload.params.get("path") ?? undefined,
      allowInsecure: asksToSkipCertVerification(payload.params),
    }, address, notes);
    return finishNode(tag, "vmess", {
      address, port, id: payload.id, security: payload.security || "auto",
    }, stream, payload.remark, notes);
  }

  const json = payload.json;
  const address = normalizeAddress(stringField(json.add));
  const port = parsePort(stringField(json.port));
  const id = stringField(json.id);
  if (!id) throw new XrayShareLinkError("MALFORMED", "vmess 链接缺少用户 id");
  const network = stringField(json.net) || "tcp";
  const headerType = stringField(json.type);
  const notes: StreamNotes = { warnings: [] };
  const stream = buildStreamSettings({
    network,
    security: stringField(json.tls),
    host: stringField(json.host),
    path: stringField(json.path),
    serviceName: stringField(json.path) || stringField(json.serviceName),
    mode: network === "grpc" ? (headerType === "multi" ? "multi" : "gun") : stringField(json.mode),
    headerType: network === "grpc" ? undefined : headerType,
    seed: stringField(json.path),
    quicSecurity: stringField(json.host),
    quicKey: stringField(json.path),
    sni: stringField(json.sni),
    fingerprint: stringField(json.fp),
    alpn: stringField(json.alpn),
    certificatePins: stringField(json.pcs),
    verifyNames: stringField(json.vcn),
    ech: stringField(json.ech),
    allowInsecure: asksToSkipCertVerification(Object.entries(json)),
  }, address, notes);
  return finishNode(tag, "vmess", {
    address, port, id, security: stringField(json.scy) || "auto",
  }, stream, stringField(json.ps), notes);
}

function parseVless(link: string, tag: string): ParsedXrayShareLink {
  const url = parseUrl(link, "vless");
  const address = normalizeAddress(url.hostname);
  const port = parsePort(url.port);
  const id = safeDecodeUriComponent(url.username);
  if (!id) throw new XrayShareLinkError("MALFORMED", "vless 链接缺少用户 id");
  const params = url.searchParams;
  const notes: StreamNotes = { warnings: [] };
  const stream = buildStreamSettings(transportParamsFromQuery(params, notes), address, notes);
  const encryption = params.get("encryption") || "none";
  const flow = params.get("flow")?.trim();
  return finishNode(tag, "vless", { address, port, id, encryption, ...(flow ? { flow } : {}) }, stream, fragmentRemark(url), notes);
}

function parseTrojan(link: string, tag: string): ParsedXrayShareLink {
  const url = parseUrl(link, "trojan");
  const address = normalizeAddress(url.hostname);
  const port = parsePort(url.port);
  const password = safeDecodeUriComponent(url.username) + (url.password ? `:${safeDecodeUriComponent(url.password)}` : "");
  if (!password) throw new XrayShareLinkError("MALFORMED", "trojan 链接缺少密码");
  const params = url.searchParams;
  const notes: StreamNotes = { warnings: [] };
  const transport = transportParamsFromQuery(params, notes);
  // Trojan is TLS by definition; a link that says nothing means "tls", not "none".
  if (!params.has("security")) transport.security = "tls";
  const stream = buildStreamSettings(transport, address, notes);
  return finishNode(tag, "trojan", { address, port, password }, stream, fragmentRemark(url), notes);
}

function parseShadowsocks(link: string, tag: string): ParsedXrayShareLink {
  const withoutScheme = link.slice("ss://".length);
  const hash = withoutScheme.indexOf("#");
  const remark = hash === -1 ? "" : safeDecodeUriComponent(withoutScheme.slice(hash + 1)).trim();
  let body = hash === -1 ? withoutScheme : withoutScheme.slice(0, hash);
  const queryIndex = body.indexOf("?");
  const query = queryIndex === -1 ? new URLSearchParams() : new URLSearchParams(body.slice(queryIndex + 1));
  if (queryIndex !== -1) body = body.slice(0, queryIndex);
  body = body.replace(/\/+$/, "");

  let method = "";
  let password = "";
  let address = "";
  let portText = "";

  const at = body.lastIndexOf("@");
  if (at === -1) {
    // Legacy: ss://base64(method:password@host:port)
    const decoded = decodeBase64OrThrow(body, "ss 链接不是有效的 SIP002 或 legacy 格式");
    const match = decoded.match(/^(.+?):(.*)@(.+):(\d+)$/);
    if (!match) throw new XrayShareLinkError("MALFORMED", "ss 链接不是有效的 SIP002 或 legacy 格式");
    [, method, password, address, portText] = match;
  } else {
    const userInfo = body.slice(0, at);
    const server = body.slice(at + 1);
    const credentials = decodeShadowsocksUserInfo(userInfo);
    method = credentials.method;
    password = credentials.password;
    const hostPort = splitHostPort(server);
    address = hostPort.host;
    portText = hostPort.port;
  }

  address = normalizeAddress(address);
  const port = parsePort(portText);
  if (!method) throw new XrayShareLinkError("MALFORMED", "ss 链接缺少加密方法");

  const settings: XrayOutbound["settings"] = { address, port, method, password };
  if (isTruthyParam(query.get("uot"))) settings.uot = true;
  const notes: StreamNotes = { warnings: [] };
  const { warnings } = notes;
  let stream: XrayStreamSettings | undefined;
  const plugin = query.get("plugin");
  if (plugin) {
    const pluginOptions = parsePluginOptions(plugin);
    if (pluginOptions.name === "obfs-local" || pluginOptions.name === "simple-obfs") {
      const obfs = pluginOptions.options.get("obfs");
      const obfsHost = pluginOptions.options.get("obfs-host") ?? "";
      if (obfs === "http") {
        stream = buildStreamSettings({ network: "tcp", headerType: "http", host: obfsHost, path: "/" }, address, notes);
      } else {
        warnings.push(`simple-obfs ${obfs ?? ""} 模式不受 Xray-core 支持，插件参数已忽略。`.replace("  ", " "));
      }
    } else if (pluginOptions.name === "v2ray-plugin") {
      const mode = pluginOptions.options.get("mode") ?? "websocket";
      if (mode === "websocket") {
        stream = buildStreamSettings({
          network: "ws",
          security: pluginOptions.options.has("tls") ? "tls" : "none",
          host: pluginOptions.options.get("host") ?? "",
          path: pluginOptions.options.get("path") ?? "/",
          certificatePins: pluginOptions.options.get("pcs"),
          allowInsecure: asksToSkipCertVerification(pluginOptions.options),
        }, address, notes);
      } else {
        warnings.push(`v2ray-plugin ${mode} 模式不受支持，插件参数已忽略。`);
      }
    } else {
      warnings.push(`未知插件 ${pluginOptions.name} 已忽略。`);
    }
  }
  return finishNode(tag, "shadowsocks", settings, stream, remark, notes);
}

function parseSocksUrl(link: string, tag: string): ParsedXrayShareLink {
  const normalized = link.replace(/^socks5h?:\/\//i, "socks://");
  const url = parseUrl(normalized, "socks");
  const address = normalizeAddress(url.hostname);
  const port = url.port ? parsePort(url.port) : 1080;
  const credentials = decodeSocksUserInfo(url);
  return finishNode(tag, "socks", { address, port, ...credentials }, undefined, fragmentRemark(url), { warnings: [] });
}

function parseHostPortCredentials(link: string, tag: string): ParsedXrayShareLink {
  const parts = link.split(":");
  if (parts.length !== 2 && parts.length !== 4) {
    throw new XrayShareLinkError("MALFORMED", "host:port 格式需要是 host:port 或 host:port:user:pass");
  }
  const address = normalizeAddress(parts[0]);
  const port = parsePort(parts[1]);
  const credentials = parts.length === 4 ? { user: parts[2], pass: parts[3] } : undefined;
  return finishNode(tag, "socks", { address, port, ...credentials }, undefined, "", { warnings: [] });
}

/** Hysteria2 URI values carry "100" or "100 mbps"; Xray's Brutal rates want an explicit unit. */
function hysteriaBandwidth(value: string | null): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/i);
  if (!match) return undefined;
  return /[a-z]/i.test(text) ? text : `${match[1]} mbps`;
}

/**
 * A certificate's SHA-256 as Xray wants it: plain lowercase hex. Links carry it as hex, as the
 * colon-separated form openssl prints, or as base64.
 */
function certificateFingerprintHex(value: string): string | undefined {
  // "-" is a base64url character too, so separators only count when what is left is a whole digest.
  const hex = value.replace(/[:\s-]/g, "");
  if (/^[0-9a-f]{64}$/i.test(hex)) return hex.toLowerCase();
  try {
    // An unescaped "+" in a query string arrives as a space, at either end too.
    const normalized = value.replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    if (binary.length !== 32) return undefined;
    return Array.from(binary, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

/**
 * How the server certificate is trusted: a pin, other names, ECH — and the one request Xray-core no
 * longer honours. A pinned leaf certificate is accepted without any other verification, so it covers
 * what `allowInsecure` was used for. Without a usable pin the certificate is verified as usual, which
 * works for every server with a valid one (feeds often set the flag on all nodes), and is noted.
 */
function applyCertificatePolicy(
  tls: XrayTlsSettings,
  params: Pick<TransportParams, "certificatePins" | "verifyNames" | "ech" | "allowInsecure">,
  notes: StreamNotes,
): void {
  const pins: string[] = [];
  for (const item of (params.certificatePins ?? "").split(",").filter((value) => value.trim())) {
    const hex = certificateFingerprintHex(item) ?? certificateFingerprintHex(item.trim());
    if (!hex) notes.warnings.push("证书指纹（pcs / pinSHA256）不是有效的 SHA-256，已忽略该证书固定。");
    else if (!pins.includes(hex)) pins.push(hex);
  }
  if (pins.length) tls.pinnedPeerCertSha256 = pins.join(",");
  const names = params.verifyNames?.trim();
  if (names) tls.verifyPeerCertByName = names;
  const ech = params.ech?.trim().replace(/ /g, "+");
  if (ech) tls.echConfigList = ech;
  if (params.allowInsecure && !pins.length) notes.insecureIgnored = true;
}

/**
 * Gecko is Salamander with a packet size range, which is also what makes the engine choose it. The
 * official links carry none, so Hysteria's own defaults apply; v2rayN adds these two parameters.
 */
function geckoPacketSize(params: URLSearchParams, warnings: string[]): string {
  const min = Number(params.get("minPacketSize")) || 512;
  const max = Number(params.get("maxPacketSize")) || 1200;
  if (Number.isInteger(min) && Number.isInteger(max) && min > 0 && min <= max && max <= 2048) return `${min}-${max}`;
  warnings.push("obfs=gecko 的包大小范围无效，已使用默认值 512-1200。");
  return "512-1200";
}

/**
 * hysteria2:// and hy2:// share links. Authentication, SNI, certificate pinning, Salamander
 * obfuscation, Brutal rates and port hopping all have an Xray-core counterpart; the client-side
 * tuning flags without one (fastopen, lazy) are dropped with a warning instead of failing the node.
 */
function parseHysteria2(link: string, tag: string): ParsedXrayShareLink {
  const normalized = link.replace(/^hy2:\/\//i, "hysteria2://");
  const url = parseUrl(normalized, "hysteria2");
  const address = normalizeAddress(url.hostname);
  const port = url.port ? parsePort(url.port) : 443;
  const username = safeDecodeUriComponent(url.username);
  const password = safeDecodeUriComponent(url.password);
  const auth = username + (password ? `:${password}` : "");
  const params = url.searchParams;
  const notes: StreamNotes = { warnings: [] };
  const { warnings } = notes;
  if (!auth) warnings.push("hysteria2 链接没有携带认证信息，服务端可能拒绝连接。");

  const sni = params.get("sni")?.trim() || params.get("peer")?.trim() || address;
  const tlsSettings: XrayTlsSettings = { serverName: sni, alpn: ["h3"] };
  const alpn = params.get("alpn")?.split(",").map((item) => item.trim()).filter(Boolean);
  if (alpn?.length) tlsSettings.alpn = alpn;
  applyCertificatePolicy(tlsSettings, {
    certificatePins: params.get("pcs") || params.get("pinSHA256") || undefined,
    verifyNames: params.get("vcn") ?? undefined,
    ech: params.get("ech") ?? undefined,
    allowInsecure: asksToSkipCertVerification(params),
  }, notes);

  const obfs = params.get("obfs")?.trim().toLowerCase();
  const obfsPassword = params.get("obfs-password") ?? params.get("obfsPassword") ?? "";
  const udp: NonNullable<XrayFinalMask["udp"]> = [];
  if (obfs) {
    if (obfs === "salamander" || obfs === "gecko") {
      if (!obfsPassword) warnings.push(`obfs=${obfs} 缺少 obfs-password，混淆层未启用。`);
      else udp.push({ type: "salamander", settings: { password: obfsPassword, ...(obfs === "gecko" ? { packetSize: geckoPacketSize(params, warnings) } : {}) } });
    } else {
      warnings.push(`不支持的 obfs 类型：${obfs}，混淆参数已忽略。`);
    }
  }

  const quicParams: Record<string, unknown> = {};
  const up = hysteriaBandwidth(params.get("up"));
  const down = hysteriaBandwidth(params.get("down"));
  if (up) quicParams.brutalUp = up;
  if (down) quicParams.brutalDown = down;
  const mport = (params.get("mport") ?? params.get("ports"))?.trim();
  if (mport) {
    const remotePorts = mport.replace(/\s+/g, "").replace(/:/g, "-");
    if (/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(remotePorts)) {
      udp.push({ type: "udphop", settings: { mode: "intervallocal,intervalremote", interval: 30, remotePorts } });
    } else {
      warnings.push(`端口跳跃范围 ${mport} 无效，已忽略。`);
    }
  }
  for (const ignored of ["fastopen", "lazy"]) {
    if (params.has(ignored)) warnings.push(`${ignored} 没有对应的 Xray-core 配置，已忽略。`);
  }

  const stream: XrayStreamSettings = {
    network: "hysteria",
    security: "tls",
    tlsSettings,
    hysteriaSettings: { version: 2, ...(auth ? { auth } : {}) },
    ...(udp.length || Object.keys(quicParams).length
      ? { finalmask: { ...(udp.length ? { udp } : {}), ...(Object.keys(quicParams).length ? { quicParams } : {}) } }
      : {}),
  };
  return finishNode(tag, "hysteria", { version: 2, address, port }, stream, fragmentRemark(url), notes);
}

function parseHttpUrl(link: string, tag: string): ParsedXrayShareLink {
  const url = parseUrl(link, "http");
  const address = normalizeAddress(url.hostname);
  const port = url.port ? parsePort(url.port) : url.protocol === "https:" ? 443 : 80;
  const credentials = url.username
    ? { user: safeDecodeUriComponent(url.username), pass: safeDecodeUriComponent(url.password) }
    : undefined;
  const notes: StreamNotes = { warnings: [] };
  const stream = url.protocol === "https:"
    ? buildStreamSettings({
        network: "tcp",
        security: "tls",
        sni: address,
        certificatePins: url.searchParams.get("pcs") ?? undefined,
        allowInsecure: asksToSkipCertVerification(url.searchParams),
      }, address, notes)
    : undefined;
  return finishNode(tag, "http", { address, port, ...credentials }, stream, fragmentRemark(url), notes);
}

// ---------------------------------------------------------------------------------------------
// Stream settings
// ---------------------------------------------------------------------------------------------

/** Query parameters that are read, or that describe the client rather than the connection (lowercase). */
const KNOWN_QUERY_PARAMS = new Set([
  "type", "net", "security", "host", "path", "servicename", "mode", "headertype", "seed", "quicsecurity", "key",
  "sni", "peer", "fp", "alpn", "pbk", "sid", "spx", "pqv", "authority", "mtu", "extra", "pcs", "pinsha256", "vcn", "ech",
  "insecure", "allowinsecure", "allow_insecure", "skip-cert-verify", "encryption", "flow",
  "remark", "remarks", "group", "udp", "tfo", "fastopen", "mux", "packetencoding", "level", "email", "ed", "eh",
]);

function transportParamsFromQuery(params: URLSearchParams, notes: StreamNotes): TransportParams {
  const unknown = [...new Set(params.keys())].filter((key) => !KNOWN_QUERY_PARAMS.has(key.toLowerCase()));
  if (unknown.length) notes.warnings.push(`链接参数 ${unknown.join("、")} 未被识别，已忽略。`);
  const read = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = params.get(key);
      if (value !== null && value.trim()) return value.trim();
    }
    return undefined;
  };
  return {
    network: read("type", "net"),
    security: read("security"),
    host: read("host"),
    path: read("path"),
    serviceName: read("serviceName", "servicename"),
    mode: read("mode"),
    headerType: read("headerType"),
    seed: read("seed"),
    quicSecurity: read("quicSecurity"),
    quicKey: read("key"),
    sni: read("sni", "peer"),
    fingerprint: read("fp"),
    alpn: read("alpn"),
    publicKey: read("pbk"),
    shortId: read("sid"),
    spiderX: read("spx"),
    mldsa65Verify: read("pqv"),
    authority: read("authority"),
    mtu: read("mtu"),
    xhttpExtra: read("extra"),
    certificatePins: params.get("pcs") || params.get("pinSHA256") || undefined,
    verifyNames: read("vcn"),
    ech: read("ech"),
    allowInsecure: asksToSkipCertVerification(params),
  };
}

/** XHTTP `extra` is handed to the engine as it is, minus the one nested field that stops it from loading. */
function parseXhttpExtra(raw: string, notes: StreamNotes): Record<string, unknown> | undefined {
  let extra: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    extra = parsed as Record<string, unknown>;
  } catch {
    notes.warnings.push("XHTTP extra 不是有效的 JSON 对象，已忽略。");
    return undefined;
  }
  const download = extra.downloadSettings as { tlsSettings?: Record<string, unknown> } | null | undefined;
  const tls = download?.tlsSettings;
  if (tls && typeof tls === "object" && "allowInsecure" in tls) {
    if (tls.allowInsecure && !tls.pinnedPeerCertSha256) notes.insecureIgnored = true;
    delete tls.allowInsecure;
  }
  return extra;
}

/** Xray's `mkcp-legacy` names for the header types share links use. */
const MKCP_HEADERS: Record<string, string> = {
  "srtp": "srtp",
  "utp": "utp",
  "wechat-video": "wechat",
  "wechat": "wechat",
  "dtls": "dtls",
  "wireguard": "wireguard",
  "dns": "dns",
};

/**
 * mKCP's packet format lives in finalmask now: `kcpSettings.header` and `seed` are still parsed but
 * ignored. The first entry is the seed (or, without one, the original obfuscation every older server
 * uses), the second the fake header.
 */
function mkcpFinalMask(params: TransportParams, notes: StreamNotes): XrayFinalMask {
  const seed = params.seed?.trim();
  const udp: NonNullable<XrayFinalMask["udp"]> = [{ type: "mkcp-legacy", settings: seed ? { value: seed } : {} }];
  const headerType = params.headerType?.trim().toLowerCase() || "none";
  if (headerType !== "none") {
    const header = MKCP_HEADERS[headerType];
    if (header) udp.push({ type: "mkcp-legacy", settings: { header } });
    else notes.warnings.push(`不支持的 mKCP 伪装类型：${headerType}，已忽略。`);
  }
  return { udp };
}

function normalizeNetwork(raw: string | undefined): XrayNetwork {
  const value = (raw ?? "").trim().toLowerCase();
  switch (value) {
    case "":
    case "tcp":
    case "raw":
      return "tcp";
    case "ws":
    case "websocket":
      return "ws";
    case "grpc":
    case "gun":
      return "grpc";
    case "h2":
    case "http":
      return "h2";
    case "kcp":
    case "mkcp":
      return "kcp";
    case "quic":
      return "quic";
    case "xhttp":
    case "splithttp":
      return "xhttp";
    case "httpupgrade":
      return "httpupgrade";
    default:
      throw new XrayShareLinkError("UNSUPPORTED_TRANSPORT", `不支持的传输方式：${value}`);
  }
}

function normalizeSecurity(raw: string | undefined): XraySecurity {
  const value = (raw ?? "").trim().toLowerCase();
  switch (value) {
    case "":
    case "none":
    case "0":
    case "false":
      return "none";
    case "tls":
    case "xtls":
    case "1":
    case "true":
      return "tls";
    case "reality":
      return "reality";
    default:
      throw new XrayShareLinkError("UNSUPPORTED_TRANSPORT", `不支持的安全层：${value}`);
  }
}

function buildStreamSettings(params: TransportParams, address: string, notes: StreamNotes): XrayStreamSettings {
  const network = normalizeNetwork(params.network);
  const security = normalizeSecurity(params.security);
  const stream: XrayStreamSettings = { network, security };
  const host = params.host?.trim() ?? "";
  const path = params.path?.trim() || "/";

  switch (network) {
    case "tcp":
      if ((params.headerType ?? "none").toLowerCase() === "http") {
        stream.tcpSettings = {
          header: {
            type: "http",
            request: {
              version: "1.1",
              method: "GET",
              path: [path],
              headers: {
                Host: host ? host.split(",").map((item) => item.trim()).filter(Boolean) : [],
                "User-Agent": [],
                "Accept-Encoding": ["gzip, deflate"],
                Connection: ["keep-alive"],
                Pragma: "no-cache",
              },
            },
          },
        };
      }
      break;
    case "ws":
      stream.wsSettings = { path, ...(host ? { host } : {}) };
      break;
    case "grpc":
      stream.grpcSettings = {
        serviceName: params.serviceName?.trim() ?? "",
        multiMode: (params.mode ?? "").toLowerCase() === "multi",
        ...(params.authority || host ? { authority: params.authority || host } : {}),
      };
      break;
    case "h2":
      notes.unsupported ??= "transport-h2";
      stream.httpSettings = { path, host: host ? host.split(",").map((item) => item.trim()).filter(Boolean) : [] };
      break;
    case "kcp": {
      const mtu = Number(params.mtu);
      stream.kcpSettings = Number.isInteger(mtu) && mtu >= 21 ? { mtu } : {};
      stream.finalmask = mkcpFinalMask(params, notes);
      break;
    }
    case "quic":
      notes.unsupported ??= "transport-quic";
      stream.quicSettings = {
        security: params.quicSecurity?.trim() || "none",
        key: params.quicKey?.trim() ?? "",
        header: { type: params.headerType?.trim() || "none" },
      };
      break;
    case "xhttp": {
      const extra = params.xhttpExtra?.trim() ? parseXhttpExtra(params.xhttpExtra, notes) : undefined;
      stream.xhttpSettings = { path, mode: params.mode?.trim() || "auto", ...(host ? { host } : {}), ...(extra ? { extra } : {}) };
      break;
    }
    case "httpupgrade":
      stream.httpupgradeSettings = { path, ...(host ? { host } : {}) };
      break;
  }

  const sni = params.sni?.trim() || (network === "ws" || network === "h2" || network === "xhttp" || network === "httpupgrade" ? host.split(",")[0]?.trim() : "") || address;
  // Clash imports up to v1.0.24 stored the certificate's digest as `fp`; the engine refuses that as a
  // ClientHello name, and read as the pin it was the stored link works.
  const fp = params.fingerprint?.trim() ?? "";
  const misplacedPin = /^[0-9a-f]{64}$/i.test(fp.replace(/:/g, "")) ? fp : "";
  const fingerprint = fp && !misplacedPin ? { fingerprint: fp } : {};
  if (security === "tls") {
    stream.tlsSettings = {
      serverName: sni,
      ...fingerprint,
      ...(params.alpn?.trim() ? { alpn: params.alpn.split(",").map((item) => item.trim()).filter(Boolean) } : {}),
    };
    applyCertificatePolicy(stream.tlsSettings, {
      ...params,
      certificatePins: [params.certificatePins, misplacedPin].filter(Boolean).join(","),
    }, notes);
  } else if (security === "reality") {
    if (!params.publicKey?.trim()) throw new XrayShareLinkError("MALFORMED", "REALITY 链接缺少 pbk 公钥");
    // An x25519 public key is 32 bytes, which base64url encodes to exactly 43 characters; Xray refuses
    // anything else at start-up, so refusing it here keeps a bad link out of the library.
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.publicKey.trim())) {
      throw new XrayShareLinkError("MALFORMED", "REALITY 公钥（pbk）格式无效：应为 43 位 base64url 字符");
    }
    // 1952 bytes in unpadded base64url; the engine refuses any other length.
    const mldsa65Verify = params.mldsa65Verify?.trim() ?? "";
    const mldsa65Valid = /^[A-Za-z0-9_-]{2603}$/.test(mldsa65Verify);
    if (mldsa65Verify && !mldsa65Valid) notes.warnings.push("REALITY 的 ML-DSA-65 公钥（pqv）格式无效，已忽略。");
    stream.realitySettings = {
      show: false,
      serverName: params.sni?.trim() || "",
      ...fingerprint,
      publicKey: params.publicKey.trim(),
      shortId: params.shortId?.trim() ?? "",
      spiderX: params.spiderX?.trim() ?? "",
      ...(mldsa65Valid ? { mldsa65Verify } : {}),
    };
  }
  return stream;
}

function transportDetail(stream: XrayStreamSettings | undefined): string | undefined {
  if (!stream) return undefined;
  const parts: string[] = [];
  if (stream.network === "ws" && stream.wsSettings) parts.push(`ws ${String(stream.wsSettings.path ?? "/")}`);
  if (stream.network === "grpc" && stream.grpcSettings) parts.push(`grpc ${String(stream.grpcSettings.serviceName ?? "")}`.trim());
  if (stream.network === "xhttp" && stream.xhttpSettings) parts.push(`xhttp ${String(stream.xhttpSettings.mode ?? "auto")}`);
  if (stream.network === "kcp") parts.push(`mkcp ${String(stream.finalmask?.udp?.find((mask) => mask.settings.header)?.settings.header ?? "none")}`);
  if (stream.network === "h2" && stream.httpSettings) parts.push(`h2 ${String(stream.httpSettings.path ?? "/")}`);
  if (stream.network === "httpupgrade" && stream.httpupgradeSettings) parts.push(`httpupgrade ${String(stream.httpupgradeSettings.path ?? "/")}`);
  if (stream.network === "hysteria") {
    const obfs = stream.finalmask?.udp?.find((mask) => mask.type === "salamander");
    parts.push(obfs ? `hysteria2 · ${obfs.settings.packetSize ? "gecko" : "salamander"}` : "hysteria2");
  }
  if (stream.security === "reality" && stream.realitySettings?.serverName) parts.push(`reality ${stream.realitySettings.serverName}`);
  if (stream.security === "tls" && stream.tlsSettings?.serverName) parts.push(`tls ${stream.tlsSettings.serverName}`);
  return parts.length ? parts.join(" · ") : undefined;
}

function finishNode(
  tag: string,
  protocol: XrayProtocol,
  settings: XrayOutbound["settings"],
  stream: XrayStreamSettings | undefined,
  remark: string,
  notes: StreamNotes,
): ParsedXrayShareLink {
  const outbound: XrayOutbound = { tag, protocol, settings };
  if (stream) outbound.streamSettings = stream;
  return {
    outbound,
    summary: {
      protocol,
      address: settings.address,
      port: settings.port,
      network: stream?.network ?? "tcp",
      security: stream?.security ?? "none",
      remark: remark.trim(),
      transportDetail: transportDetail(stream),
      warnings: notes.warnings,
      ...(notes.unsupported ? { unsupported: notes.unsupported } : {}),
      ...(notes.insecureIgnored ? { insecureIgnored: true } : {}),
    },
  };
}

function applySocketOptions(outbound: XrayOutbound, options: NonNullable<XrayStreamSettings["sockopt"]>): void {
  const stream = outbound.streamSettings ??= { network: "tcp", security: "none" };
  stream.sockopt = { ...stream.sockopt, ...options };
}

/**
 * Behind a `dialerProxy` the engine knows the server only as 0.0.0.0, and that is what the first hop
 * would dial. The node then stays on its own port; the front proxy hides that from the local network.
 */
function dropPortHopping(outbound: XrayOutbound): void {
  const finalmask = outbound.streamSettings?.finalmask;
  if (!finalmask?.udp) return;
  finalmask.udp = finalmask.udp.filter((mask) => mask.type !== "udphop");
  if (!finalmask.udp.length) delete finalmask.udp;
}

function applyUtlsFingerprint(outbound: XrayOutbound, fingerprint: string | undefined): void {
  const stream = outbound.streamSettings;
  if (!stream || !fingerprint) return;
  if (stream.security === "tls") {
    stream.tlsSettings = { ...(stream.tlsSettings ?? {}) };
    if (!stream.tlsSettings.fingerprint) stream.tlsSettings.fingerprint = fingerprint;
  }
  if (stream.security === "reality" && stream.realitySettings && !stream.realitySettings.fingerprint) {
    stream.realitySettings = { ...stream.realitySettings, fingerprint };
  }
}

function cloneOutbound(outbound: XrayOutbound, tag: string): XrayOutbound {
  return { ...(JSON.parse(JSON.stringify(outbound)) as XrayOutbound), tag };
}

// ---------------------------------------------------------------------------------------------
// Small parsing helpers
// ---------------------------------------------------------------------------------------------

export function decodeBase64Content(value: string): string {
  const normalized = value.trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8").decode(bytes);
}

export function looksLikeBase64(value: string): boolean {
  return value.length > 0 && /^[A-Za-z0-9+/=_-]+$/.test(value);
}

function isMostlyPrintableText(text: string): boolean {
  if (!text) return false;
  if (text.includes("�")) return false;
  let printable = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) printable += 1;
  }
  return printable / [...text].length >= 0.95;
}

function decodeBase64OrThrow(value: string, message: string): string {
  try {
    return decodeBase64Content(value);
  } catch {
    throw new XrayShareLinkError("MALFORMED", message);
  }
}

function parseUrl(link: string, expectedProtocol: string): URL {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new XrayShareLinkError("MALFORMED", `${expectedProtocol} 链接格式无效`);
  }
  if (!url.hostname) throw new XrayShareLinkError("INVALID_ADDRESS", `${expectedProtocol} 链接缺少服务器地址`);
  return url;
}

function fragmentRemark(url: URL): string {
  return url.hash ? safeDecodeUriComponent(url.hash.slice(1)).trim() : "";
}

function decodeShadowsocksUserInfo(userInfo: string): { method: string; password: string } {
  const decodedInfo = safeDecodeUriComponent(userInfo);
  if (decodedInfo.includes(":")) {
    // SIP002 with a plaintext (percent-encoded) userinfo, the shape Shadowsocks-2022 keys use.
    const colon = decodedInfo.indexOf(":");
    return { method: decodedInfo.slice(0, colon), password: decodedInfo.slice(colon + 1) };
  }
  let decoded: string;
  try {
    decoded = decodeBase64Content(decodedInfo);
  } catch {
    throw new XrayShareLinkError("MALFORMED", "ss 链接的用户信息既不是 base64 也不是 method:password");
  }
  const colon = decoded.indexOf(":");
  if (colon === -1) throw new XrayShareLinkError("MALFORMED", "ss 链接的用户信息缺少 method:password");
  return { method: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

function decodeSocksUserInfo(url: URL): { user: string; pass: string } | undefined {
  if (!url.username && !url.password) return undefined;
  if (url.password || url.username.includes("%3A") || url.username.includes(":")) {
    return { user: safeDecodeUriComponent(url.username), pass: safeDecodeUriComponent(url.password) };
  }
  // v2rayN writes socks://base64(user:pass)@host:port. URL escapes the "=" padding other clients keep.
  const user = safeDecodeUriComponent(url.username);
  if (looksLikeBase64(user)) {
    try {
      const decoded = decodeBase64Content(user);
      const colon = decoded.indexOf(":");
      if (colon !== -1) return { user: decoded.slice(0, colon), pass: decoded.slice(colon + 1) };
    } catch {
      // Not base64; treat the username as a plain user without a password.
    }
  }
  return { user, pass: "" };
}

function parsePluginOptions(plugin: string): { name: string; options: Map<string, string> } {
  const [name = "", ...rest] = safeDecodeUriComponent(plugin).split(";");
  const options = new Map<string, string>();
  for (const item of rest) {
    const equals = item.indexOf("=");
    if (equals === -1) options.set(item.trim(), "");
    else options.set(item.slice(0, equals).trim(), item.slice(equals + 1).trim());
  }
  return { name: name.trim(), options };
}

function splitHostPort(value: string): { host: string; port: string } {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close === -1) throw new XrayShareLinkError("INVALID_ADDRESS", "IPv6 地址缺少右括号");
    const host = trimmed.slice(1, close);
    const port = trimmed.slice(close + 1).replace(/^:/, "");
    return { host, port };
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon === -1) return { host: trimmed, port: "" };
  return { host: trimmed.slice(0, colon), port: trimmed.slice(colon + 1) };
}

function normalizeAddress(value: string): string {
  let address = value.trim();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  if (!address || /[\s/]/.test(address)) throw new XrayShareLinkError("INVALID_ADDRESS", "服务器地址无效");
  return address;
}

function formatAddress(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

function parsePort(value: string | number | undefined): number {
  const port = typeof value === "number" ? value : Number.parseInt(String(value ?? "").trim(), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new XrayShareLinkError("INVALID_PORT", "端口必须在 1-65535 之间");
  return port;
}

function stringField(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function isTruthyParam(value: string | null | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "tls";
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** How much `xrayNodeIdentity` overlooks. */
export type XrayLooseIdentity = boolean | "same-client";

/**
 * What makes two share links the same node: the outbound they generate — endpoint, credentials and
 * transport — without the remark (a `#fragment`, or `ps` inside a VMess payload) and without the
 * panel's own tag. A subscription that renames a node still lists the same node.
 *
 * `loose` leaves out what a feed can change, or an older panel converted differently, without it being
 * another node: the pinned certificate, and Clash `network: http`, which was stored as H2 up to v1.0.24;
 * and unless it is "same-client", also what up to v1.0.24 was lost (VLESS encryption, gecko packet sizes)
 * or taken from the wrong field (the uTLS name). Only good for recognising a subscription's own member
 * again, never for calling two entries duplicates.
 */
export function xrayNodeIdentity(link: string, options: { loose?: XrayLooseIdentity } = {}): string {
  const parsed = tryParseXrayShareLink(link.trim());
  if (!parsed) return `link:${link.trim().replace(/#.*$/, "")}`;
  const { tag: _tag, ...outbound } = parsed.outbound as XrayOutbound & { tag?: string };
  const stream = outbound.streamSettings;
  if (options.loose && stream) {
    delete stream.tlsSettings?.pinnedPeerCertSha256;
    const obfuscation = stream.tcpSettings?.header as { request?: { path?: string[] } } | undefined;
    if (stream.network === "h2" || obfuscation) {
      const path = obfuscation ? obfuscation.request?.path?.[0] : stream.httpSettings?.path;
      outbound.streamSettings = { network: "h2", security: stream.security, httpSettings: { path } };
    }
  }
  if (options.loose === true) {
    delete outbound.settings.encryption;
    delete stream?.tlsSettings?.fingerprint;
    delete stream?.realitySettings?.fingerprint;
    for (const mask of stream?.finalmask?.udp ?? []) {
      if (mask.settings.packetSize) mask.settings.packetSize = "";
    }
  }
  return `outbound:${JSON.stringify(outbound)}`;
}

/**
 * The identity of a library proxy: for an xray entry its node, for a native proxy its endpoint and
 * credentials. Names, notes, chains and IP strategy are the panel's metadata and take no part.
 */
export function proxyNodeIdentity(proxy: {
  scheme: string;
  host: string;
  port: string;
  username?: string;
  password?: string;
  shareLink?: string;
}, options: { loose?: XrayLooseIdentity } = {}): string {
  if (proxy.scheme === "xray") {
    const outbound = options.loose ? tryParseXrayShareLink(proxy.shareLink ?? "")?.outbound : undefined;
    // An https proxy is only an xray entry while it has a pinned certificate; up to v1.0.24 it never was.
    if (outbound?.protocol === "http" && outbound.streamSettings?.security === "tls") {
      const { address, port, user, pass } = outbound.settings;
      return `https://${user ?? ""}:${pass ?? ""}@${address}:${port}`;
    }
    return `xray:${xrayNodeIdentity(proxy.shareLink ?? "", options)}`;
  }
  return `${proxy.scheme}://${proxy.username ?? ""}:${proxy.password ?? ""}@${proxy.host}:${proxy.port}`;
}
