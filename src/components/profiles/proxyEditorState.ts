import type { TranslationKey } from "../../i18n";
import { type BrowserProfile, buildProxyUrl, proxyUrlFromParts } from "../../shared/profile";
import { parseProxyUrlText } from "../../shared/proxyUrlText";

/**
 * Text typed into the proxy URL field that the draft cannot represent verbatim: a half-typed or
 * unsupported address, or a vendor line stored as its canonical URL. It lives above the proxy tab
 * because switching tabs unmounts that tab, while Save and Launch still have to know about it.
 *
 * `key` pins the text to the proxy it was typed over. Any other change of that proxy (a part field, a
 * library pick, a config import, another draft) makes the text obsolete without anyone clearing it.
 */
export type ProxyUrlInput = { key: string; text: string } | null;

/** The answer of the last exit check, with the profile and the proxy it was asked about. */
export type ProxyCheckResult = { profileId: string; exitKey: string; text: string } | null;

export function proxyUrlKey({ id, proxy }: Pick<BrowserProfile, "id" | "proxy">): string {
  return [id, proxy.raw, proxy.scheme, proxy.host, proxy.port].join("\u0000");
}

export function proxyUrlFieldText(draft: BrowserProfile, input: ProxyUrlInput): string {
  if (input?.key === proxyUrlKey(draft)) return input.text;
  return draft.proxy.raw || proxyUrlFromParts(draft.proxy);
}

/** The inline error of the URL field, also while the proxy is switched off. */
export function proxyUrlFieldError(
  draft: BrowserProfile,
  input: ProxyUrlInput,
  t: (key: TranslationKey) => string,
): string {
  if (draft.proxy.scheme === "xray" || input?.key !== proxyUrlKey(draft)) return "";
  return input.text.trim() && !parseProxyUrlText(input.text, draft.proxy.scheme) ? t("error.proxyUrlInvalid") : "";
}

/**
 * Why the draft must not be saved or launched. The draft still holds the previous proxy while the field
 * shows something unreadable, so going ahead would use a proxy the user believes was replaced. With the
 * proxy switched off nothing would use either one.
 */
export function proxyUrlBlockReason(
  draft: BrowserProfile,
  input: ProxyUrlInput,
  t: (key: TranslationKey) => string,
): string {
  return draft.proxy.enabled ? proxyUrlFieldError(draft, input, t) : "";
}

export function proxyCheckResult(profile: BrowserProfile, text: string): NonNullable<ProxyCheckResult> {
  return { profileId: profile.id, exitKey: proxyExitKey(profile), text };
}

/** Empty unless the result was measured for this very draft and the proxy it has now. */
export function proxyCheckText(draft: BrowserProfile | null, result: ProxyCheckResult): string {
  if (!draft || !result || result.profileId !== draft.id) return "";
  return result.exitKey === proxyExitKey(draft) ? result.text : "";
}

/**
 * What decides the exit, rather than the whole proxy object: a save normalizes the display fields, and
 * that must not hide the result of the check that triggered it.
 */
function proxyExitKey({ proxy }: BrowserProfile): string {
  return JSON.stringify([
    buildProxyUrl(proxy) ?? "",
    proxy.scheme === "xray" ? proxy.shareLink.trim() : "",
    proxy.preProxyId,
    proxy.ipStrategy,
  ]);
}
