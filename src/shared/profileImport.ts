import {
  type BrowserProfile,
  type ProxySettings,
  normalizeProxyScheme,
  parseProxyUrlInput,
  proxyUrlFromParts,
} from "./profile";
import { SECRET_MASK } from "./secretMasking";
import { isMaskedXrayShareLink } from "./xray";

/** An imported environment whose file carried a mask where a credential belongs. */
export interface ImportedCredentialNotice {
  id: string;
  name: string;
}

export interface ProfileImportResult {
  imported: number;
  profiles: BrowserProfile[];
  /** Environments that need their credentials entered again; empty when the file carried real ones. */
  credentialsRequired: ImportedCredentialNotice[];
}

const MASKED_PASSWORD_RE = /:\*{4}@/g;

/**
 * Checks one entry of an import file. An unsupported proxy scheme is refused here, because
 * `normalizeProfile` also reads stored rows, must not throw, and would turn `socks4` into `http`.
 */
export function assertImportableProfile(input: unknown): asserts input is Partial<BrowserProfile> {
  if (!isRecord(input)) {
    throw Object.assign(new Error("导入文件中的配置必须是对象"), { status: 400, code: "PROFILE_IMPORT_INVALID" });
  }
  if (input.proxy === undefined || input.proxy === null) return;
  if (!isRecord(input.proxy)) {
    // Read as "no proxy", it would import an environment that launches from this machine's own address.
    throw Object.assign(new Error("导入文件中的代理必须是对象"), { status: 400, code: "PROFILE_IMPORT_INVALID" });
  }
  const { scheme, raw } = input.proxy;
  const rawScheme = typeof raw === "string" ? raw.trim().match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] : undefined;
  for (const candidate of [scheme, rawScheme]) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    if (typeof candidate === "string" && normalizeProxyScheme(candidate)) continue;
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "-";
    throw Object.assign(new Error(`配置「${name}」的代理协议不受支持：${String(candidate)}`), {
      status: 400,
      code: "PROFILE_IMPORT_PROXY_SCHEME_UNSUPPORTED",
      params: { name, scheme: String(candidate) },
    });
  }
}

/**
 * Removes the masks a shared export writes in place of secrets, so none is stored as if it were the
 * secret. The proxy stays enabled: without its password it fails the pre-launch check, while turning
 * it off would launch the environment from this machine's own address.
 */
export function stripMaskedSecrets(input: Partial<BrowserProfile>): { profile: Partial<BrowserProfile>; stripped: boolean } {
  let stripped = false;
  const profile = { ...input };

  if (isRecord(input.proxy)) {
    const proxy = { ...input.proxy } as ProxySettings;
    if (proxy.password === SECRET_MASK) {
      proxy.password = "";
      stripped = true;
    }
    if (typeof proxy.raw === "string" && proxy.raw.search(MASKED_PASSWORD_RE) >= 0) {
      const parsed = parseProxyUrlInput(proxy.raw);
      proxy.raw = parsed ? proxyUrlFromParts({ ...parsed, password: "" }) : proxy.raw.replace(MASKED_PASSWORD_RE, "@");
      stripped = true;
    }
    if (typeof proxy.shareLink === "string" && isMaskedXrayShareLink(proxy.shareLink)) {
      proxy.shareLink = "";
      stripped = true;
    }
    profile.proxy = proxy;
  }

  if (isRecord(input.runtime) && Array.isArray(input.runtime.extraArgs)) {
    const extraArgs = input.runtime.extraArgs.flatMap((arg) => {
      if (typeof arg !== "string") return [arg];
      if (arg.trim().endsWith(`=${SECRET_MASK}`)) return [];
      return [arg.replace(MASKED_PASSWORD_RE, "@")];
    });
    if (extraArgs.length !== input.runtime.extraArgs.length || extraArgs.some((arg, index) => arg !== input.runtime?.extraArgs[index])) {
      profile.runtime = { ...input.runtime, extraArgs };
      stripped = true;
    }
  }

  if (isRecord(input.advanced)) {
    const advanced = { ...input.advanced };
    for (const key of ["launchOptionsJson", "contextOptionsJson"] as const) {
      const text = advanced[key];
      if (typeof text !== "string" || !text.includes(SECRET_MASK)) continue;
      const clean = stripMaskedJson(text);
      if (clean === text) continue;
      advanced[key] = clean;
      stripped = true;
    }
    profile.advanced = advanced;
  }

  return { profile, stripped };
}

/** Puts the stored credentials back where a caller that only saw the masked settings sends the mask. */
export function keepStoredProxySecrets(stored: ProxySettings, patch: ProxySettings): ProxySettings {
  if (!isRecord(patch)) return patch;
  const next = { ...patch } as ProxySettings;
  if (next.password === SECRET_MASK) next.password = stored.password;
  if (typeof next.raw === "string" && next.raw.search(MASKED_PASSWORD_RE) >= 0) {
    const parsed = parseProxyUrlInput(next.raw);
    const password = parseProxyUrlInput(stored.raw)?.password || stored.password;
    next.raw = parsed ? proxyUrlFromParts({ ...parsed, password }) : next.raw.replace(MASKED_PASSWORD_RE, "@");
  }
  if (typeof next.shareLink === "string" && isMaskedXrayShareLink(next.shareLink)) next.shareLink = stored.shareLink;
  return next;
}

function stripMaskedJson(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.replaceAll(`"${SECRET_MASK}"`, `""`).replace(MASKED_PASSWORD_RE, "@");
  }
  const clean = withoutMasks(parsed);
  return clean === REMOVED ? "" : JSON.stringify(clean, null, 2);
}

const REMOVED = Symbol("removed");

/**
 * Drops masked entries. A list item or `httpCredentials` that lost one of its own fields goes
 * entirely: a cookie without a value or a login without a password makes the browser refuse the
 * whole options object.
 */
function withoutMasks(value: unknown): unknown {
  if (typeof value === "string") return value === SECRET_MASK ? REMOVED : value.replace(MASKED_PASSWORD_RE, "@");
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const clean = withoutMasks(item);
        return isRecord(item) && isRecord(clean) && Object.keys(clean).length < Object.keys(item).length ? REMOVED : clean;
      })
      .filter((item) => item !== REMOVED);
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = withoutMasks(item);
    if (clean === REMOVED) continue;
    if (key === "httpCredentials" && isRecord(item) && isRecord(clean) && Object.keys(clean).length < Object.keys(item).length) continue;
    result[key] = clean;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
