import net from "node:net";
import type express from "express";
import { StartupError } from "./startupError";

/**
 * Keeps web pages other than the panel's own out of the API.
 *
 * Binding to 127.0.0.1 does not do that by itself: every page the user visits can send requests to a
 * loopback port, and a page whose hostname is re-pointed at 127.0.0.1 (DNS rebinding) is even
 * same-origin with the panel. The first case shows in `Origin` / `Sec-Fetch-Site`, the second only in
 * `Host`, so both are checked. Clients that are not browsers send neither header and are unaffected.
 */

export type ApiRequestGuardOptions = {
  /** Extra hostnames the panel is reachable under, already normalized by `parseAllowedHosts`. */
  allowedHosts?: readonly string[];
  /** Origins that are trusted whatever the Host is, such as the Tauri webview's. */
  isTrustedOrigin?: (origin: string) => boolean;
};

type GuardedHeaders = {
  host?: string;
  origin?: string;
  secFetchSite?: string;
};

export type ApiRequestRejection = "REQUEST_HOST_NOT_ALLOWED" | "REQUEST_ORIGIN_NOT_ALLOWED";

/** Reads a comma-separated host list; a port or scheme in an entry is ignored. */
export function parseAllowedHosts(value: string | undefined): string[] {
  const hosts = (value ?? "").split(",").flatMap((entry) => {
    const text = entry.trim();
    if (!text) return [];
    const hostname = parseUrl(text.includes("://") ? text : `http://${text}`)?.hostname;
    if (!hostname) throw new StartupError(`CBPANEL_ALLOWED_HOSTS contains an invalid host name: ${text}`);
    return [hostname];
  });
  return [...new Set(hosts)];
}

export function rejectApiRequest(headers: GuardedHeaders, options: ApiRequestGuardOptions = {}): ApiRequestRejection | undefined {
  const allowedHosts = options.allowedHosts ?? [];
  const target = headers.host ? parseUrl(`http://${headers.host}`) : undefined;
  if (!target || !isAllowedHostname(target.hostname, allowedHosts)) return "REQUEST_HOST_NOT_ALLOWED";

  if (headers.origin === undefined) {
    // Browsers leave Origin out of navigations and simple GETs, but still say where they came from.
    return headers.secFetchSite === "cross-site" || headers.secFetchSite === "same-site"
      ? "REQUEST_ORIGIN_NOT_ALLOWED"
      : undefined;
  }
  if (options.isTrustedOrigin?.(headers.origin)) return undefined;

  const origin = parseUrl(headers.origin);
  if (!origin || (origin.protocol !== "http:" && origin.protocol !== "https:")) return "REQUEST_ORIGIN_NOT_ALLOWED";
  // Read the Host with the origin's scheme, so a proxy that terminates TLS on the default port matches.
  if (parseUrl(`${origin.protocol}//${headers.host}`)?.host === origin.host) return undefined;
  // A reverse proxy may rewrite Host to its upstream while the browser reports the public name.
  if (allowedHosts.includes(origin.hostname)) return undefined;
  // So does a local dev proxy such as Vite's. Another local page calling the panel directly has the same
  // Origin shape, but its browser reports that request as same-site or cross-site.
  if (isLoopbackHostname(origin.hostname) && isLoopbackHostname(target.hostname)
    && (headers.secFetchSite === undefined || headers.secFetchSite === "same-origin")) return undefined;
  return "REQUEST_ORIGIN_NOT_ALLOWED";
}

export function createApiRequestGuard(options: ApiRequestGuardOptions): express.RequestHandler {
  return (request, response, next) => {
    const host = request.header("host");
    const origin = request.header("origin");
    const code = rejectApiRequest({ host, origin, secFetchSite: request.header("sec-fetch-site") }, options);
    if (!code) {
      next();
      return;
    }
    response.status(403).json(code === "REQUEST_HOST_NOT_ALLOWED"
      ? {
          error: `不允许通过主机名 ${host ?? ""} 访问 CBPanel。如需使用该名称，请将它加入 CBPANEL_ALLOWED_HOSTS 环境变量。`,
          code,
          params: { host: host ?? "" },
        }
      : {
          error: "已拒绝来自其他网页的请求。如果 CBPanel 位于反向代理之后，请将对外的主机名加入 CBPANEL_ALLOWED_HOSTS 环境变量。",
          code,
          params: { origin: origin ?? "" },
        });
  };
}

function isAllowedHostname(hostname: string, allowedHosts: readonly string[]): boolean {
  // An IP address cannot be rebound: a page only carries it as Host when it was loaded from it. The panel
  // itself listens on loopback, so another address here means the user forwards a port to it.
  return isLoopbackHostname(hostname) || net.isIP(unbracket(hostname)) !== 0 || allowedHosts.includes(hostname);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

function unbracket(hostname: string): string {
  return hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
