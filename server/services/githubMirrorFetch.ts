import { rewriteGithubDownloadUrl } from "../../src/shared/githubMirror";
import { resolveGithubMirrorPrefix, type AppSettings } from "../../src/shared/settings";

// The SDK allows ten seconds for the manifest, so a mirror that hangs has to leave time for the direct request.
const MANIFEST_MIRROR_TIMEOUT_MS = 5_000;

let originalFetch: typeof fetch | undefined;
let installedFetch: typeof fetch | undefined;
let installedPrefix: string | undefined;

export function applyGithubMirrorFetch(settings: AppSettings, resolvedPrefix?: string): void {
  const prefix = resolvedPrefix ?? resolveGithubMirrorPrefix(settings.networkTrace);
  if (!prefix) {
    restoreGithubMirrorFetch();
    return;
  }
  if (installedPrefix === prefix && installedFetch && globalThis.fetch === installedFetch) return;

  restoreGithubMirrorFetch();
  const baseFetch = globalThis.fetch;
  originalFetch = baseFetch;
  installedFetch = (input, init) => {
    // Read per request: another layer can sit on top of this wrapper when the mirror changes, and then
    // it cannot be unwound, only told what to do.
    const originalUrl = fetchInputUrl(input);
    const rewrite = originalUrl ? rewriteGithubDownloadUrl(originalUrl, installedPrefix) : undefined;
    if (!rewrite) return baseFetch(input, init);
    const mirrored = rebuildFetchInput(input, rewrite.rewrittenUrl);
    if (rewrite.kind !== "cloakbrowser-pro-manifest") return baseFetch(mirrored, init);
    return fetchMirroredManifest(baseFetch, mirrored, init).then((response) => response ?? baseFetch(input, init));
  };
  installedPrefix = prefix;
  globalThis.fetch = installedFetch;
}

export function restoreGithubMirrorFetch(): void {
  if (originalFetch && installedFetch && globalThis.fetch === installedFetch) {
    globalThis.fetch = originalFetch;
  }
  originalFetch = undefined;
  installedFetch = undefined;
  installedPrefix = undefined;
}

/**
 * The manifest is requested after the whole browser archive has been downloaded, and a failure throws
 * that archive away. So a mirror that is down, refuses the asset or answers with an HTML page yields
 * undefined, and the caller asks the original address. The SDK checks the signature either way.
 */
async function fetchMirroredManifest(
  baseFetch: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): Promise<Response | undefined> {
  const signals = [AbortSignal.timeout(MANIFEST_MIRROR_TIMEOUT_MS)];
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (callerSignal) signals.push(callerSignal);
  try {
    const response = await baseFetch(input, { ...init, signal: AbortSignal.any(signals) });
    if (!response.ok || response.headers.get("content-type")?.includes("text/html")) {
      await response.body?.cancel();
      return undefined;
    }
    // Read here, so that a body the mirror never finishes counts as a failure too.
    return new Response(await response.arrayBuffer(), response);
  } catch {
    return undefined;
  }
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return undefined;
}

function rebuildFetchInput(input: Parameters<typeof fetch>[0], rewrittenUrl: string): Parameters<typeof fetch>[0] {
  if (typeof input === "string") return rewrittenUrl;
  if (input instanceof URL) return new URL(rewrittenUrl);
  if (input instanceof Request) {
    const init: RequestInit = {
      cache: input.cache,
      credentials: input.credentials,
      headers: input.headers,
      integrity: input.integrity,
      keepalive: input.keepalive,
      method: input.method,
      mode: input.mode,
      redirect: input.redirect,
      referrer: input.referrer,
      referrerPolicy: input.referrerPolicy,
      signal: input.signal,
    };
    if (input.method !== "GET" && input.method !== "HEAD") init.body = input.body;
    return new Request(rewrittenUrl, init);
  }
  return input;
}
