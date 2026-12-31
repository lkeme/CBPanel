import { type ProxyScheme, type ProxyUrlParts, normalizeProxyScheme, parseProxyUrlInput, proxyUrlFromParts } from "./profile";

/**
 * Reads what a user types into a proxy URL field: a proxy URL, or the `host:port:user:pass` line most
 * vendors hand out.
 *
 * `raw` is what may be stored next to the parts. A vendor line is stored as its canonical URL, because
 * every later reader of `raw` (`buildProxyUrl`, the server) understands URLs only.
 *
 * A vendor line without a scheme keeps `fallbackScheme`, the protocol already picked in the form: the
 * line cannot name one, and guessing HTTP would silently undo a SOCKS5 choice.
 */
export function parseProxyUrlText(
  value: string,
  fallbackScheme: ProxyScheme,
): { parts: ProxyUrlParts; raw: string } | undefined {
  const parts = parseProxyUrlInput(value);
  if (parts) return { parts, raw: value };
  const vendorParts = parseVendorProxyLine(value, fallbackScheme);
  return vendorParts ? { parts: vendorParts, raw: proxyUrlFromParts(vendorParts) } : undefined;
}

function parseVendorProxyLine(value: string, fallbackScheme: ProxyScheme): ProxyUrlParts | undefined {
  const match = /^(?:([a-z0-9]+):\/\/)?([^\s:/@]+):(\d{1,5}):([^\s:]+):([^\s:]+)$/i.exec(value.trim());
  if (!match) return undefined;
  const [, schemeText, host = "", port = "", username = "", password = ""] = match;
  const scheme = schemeText ? normalizeProxyScheme(schemeText) : fallbackScheme;
  // A node carries its credentials in the share link, so this form never describes one.
  if (!scheme || (scheme === "xray" && schemeText)) return undefined;
  // `user:1234:1.2.3.4:8080` has the same shape; requiring a dotted host keeps it from being read as a
  // proxy on a machine called "user".
  if (!host.includes(".") && host.toLowerCase() !== "localhost") return undefined;
  const portNumber = Number(port);
  if (portNumber < 1 || portNumber > 65535) return undefined;
  return { scheme: scheme === "xray" ? "http" : scheme, host, port: String(portNumber), username, password };
}
