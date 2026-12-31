export const SECRET_MASK = "****";

const SENSITIVE_KEY_RE = /password|passphrase|token|secret|credential|authorization|cookie|api[-_]?key/i;
// Narrower than the JSON list: a switch name says what the switch does ("...-portable-cookies"), and
// `--password-store` only names a keyring backend.
const SENSITIVE_ARG_RE = /^--(?!password-store$)[^=]*(?:password|passphrase|token|secret|credential|authorization|api[-_]?key)/i;
// The scheme length is bounded: an open one is rescanned from every position of a long unbroken value.
const URL_PASSWORD_RE = /([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/?#:@]*):([^\s/?#]*)@/gi;
// `user:pass@host` without a scheme, as a whole value or behind a switch's `=`.
const BARE_PASSWORD_RE = /^((?:--[^\s=]+=)?[^\s/?#:@=]+):([^\s/?#]*)@(?=[^\s@]+$)/;

/** Hides the password of every `scheme://user:pass@host` inside a longer text. */
export function maskUrlPasswords(value: string): string {
  return value.replace(URL_PASSWORD_RE, `$1:${SECRET_MASK}@`);
}

export function maskChromiumArg(arg: string): string {
  const separator = arg.indexOf("=");
  if (separator > 0 && SENSITIVE_ARG_RE.test(arg.slice(0, separator).trim())) {
    return `${arg.slice(0, separator + 1)}${SECRET_MASK}`;
  }
  return maskUrlPasswords(arg).replace(BARE_PASSWORD_RE, `$1:${SECRET_MASK}@`);
}

/**
 * A copy of launch or context options that is safe to share. Header values and stored cookies are
 * hidden whatever their names are: a custom header is as likely to carry a session as a known one.
 */
export function maskSensitiveValues(value: unknown): unknown {
  if (typeof value === "string") return maskUrlPasswords(value);
  if (Array.isArray(value)) return value.map(maskSensitiveValues);
  if (!isRecord(value)) return value;

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "extraHTTPHeaders") {
      result[key] = maskRecordValues(item);
    } else if (key === "storageState" && isRecord(item)) {
      result[key] = maskStorageState(item);
    } else if (SENSITIVE_KEY_RE.test(key)) {
      result[key] = SECRET_MASK;
    } else if (key === "args" && Array.isArray(item)) {
      result[key] = item.map((arg) => (typeof arg === "string" ? maskChromiumArg(arg) : maskSensitiveValues(arg)));
    } else if (key === "proxy" && typeof item === "string") {
      result[key] = maskUrlPasswords(item).replace(BARE_PASSWORD_RE, `$1:${SECRET_MASK}@`);
    } else {
      result[key] = maskSensitiveValues(item);
    }
  }
  return result;
}

/** The same for JSON that does not parse, where only the text around a value can be matched. */
export function maskSensitiveText(value: string): string {
  return maskUrlPasswords(value).replace(
    /("[^"\n]*(?:password|passphrase|token|secret|credential|authorization|cookie|api[-_]?key)[^"\n]*"\s*:\s*")((?:[^"\\]|\\.)*)/gi,
    `$1${SECRET_MASK}`,
  );
}

function maskRecordValues(value: unknown): unknown {
  if (!isRecord(value)) return SECRET_MASK;
  return Object.fromEntries(Object.keys(value).map((key) => [key, SECRET_MASK]));
}

function maskStorageState(state: Record<string, unknown>): Record<string, unknown> {
  const hideValues = (items: unknown): unknown =>
    Array.isArray(items)
      ? items.map((item) => (isRecord(item) ? { ...item, value: SECRET_MASK } : SECRET_MASK))
      : SECRET_MASK;
  return Object.fromEntries(Object.entries(state).map(([key, item]) => {
    if (key === "cookies") return [key, hideValues(item)];
    if (key !== "origins" || !Array.isArray(item)) return [key, SECRET_MASK];
    return [key, item.map((origin) => {
      if (!isRecord(origin)) return SECRET_MASK;
      return Object.fromEntries(Object.entries(origin).map(([name, stored]) => {
        if (name === "origin") return [name, stored];
        return [name, name === "localStorage" ? hideValues(stored) : SECRET_MASK];
      }));
    })];
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
