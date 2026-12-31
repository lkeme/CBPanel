import { useMemo } from "react";

import type { TranslationKey } from "../../i18n";
import type { ProxyEntity } from "../../shared/entities";
import { networkCheckSummaryText } from "../../shared/networkCheckDisplay";
import { type RegionDisplayLocale } from "../../shared/regionDisplay";
import {
  XRAY_IP_STRATEGIES,
  XRAY_UTLS_PREFERENCES,
  type ParsedXrayShareLink,
  type XrayIpStrategy,
  type XrayUtlsFingerprint,
  type XrayUtlsPreference,
  describeXrayNode,
  isMaskedXrayShareLink,
  parseXrayShareLink,
} from "../../shared/xray";
import { Field } from "../ui/form-controls";
import { SelectMenu } from "../ui/SelectMenu";

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

export type XrayShareLinkAnalysis = {
  parsed?: ParsedXrayShareLink;
  error?: string;
  masked: boolean;
};

const IP_STRATEGY_LABELS: Record<XrayIpStrategy, TranslationKey> = {
  "auto": "ipStrategy.auto",
  "ipv4-first": "ipStrategy.ipv4-first",
  "ipv6-first": "ipStrategy.ipv6-first",
  "ipv4-only": "ipStrategy.ipv4-only",
  "ipv6-only": "ipStrategy.ipv6-only",
};

export function analyzeXrayShareLink(value: string): XrayShareLinkAnalysis {
  const trimmed = value.trim();
  if (!trimmed) return { masked: false };
  if (isMaskedXrayShareLink(trimmed)) return { masked: true };
  try {
    return { parsed: parseXrayShareLink(trimmed), masked: false };
  } catch (error) {
    return { error: (error as Error).message, masked: false };
  }
}

/** The validation message for a share-link field, or "" when the link can be saved. */
export function xrayShareLinkError(value: string, t: Translate): string {
  const analysis = analyzeXrayShareLink(value);
  if (analysis.parsed) return "";
  if (analysis.masked) return t("form.xrayNodeMasked");
  if (analysis.error) return t("form.xrayNodeInvalid", { reason: analysis.error });
  return t("proxy.editor.validationShareLink");
}

/** The proxy's name in a picker, marked when it is disabled. */
export function proxyOptionLabel(proxy: ProxyEntity, t: Translate): string {
  return proxy.status === "disabled" ? `${proxy.name} (${t("proxy.statusDisabled")})` : proxy.name;
}

export function proxyOptionMeta(proxy: ProxyEntity, t?: Translate, locale?: RegionDisplayLocale): string {
  const address = proxy.xrayNode
    ? `${proxy.xrayNode.protocol} · ${formatAddress(proxy.host)}:${proxy.port}`
    : `${proxy.scheme}://${proxy.host}:${proxy.port}`;
  return t ? `${address} · ${proxyHealthSummary(proxy, t, locale)}` : address;
}

/**
 * The last exit check in one short line, for pickers and rows that have no room for a full table.
 * It reads the same values as the library's check column — address, region, colo, latency — so a node
 * picked in the environment editor shows the delay the operator just saw on the proxy table.
 */
export function proxyHealthSummary(
  proxy: Pick<ProxyEntity, "lastCheck">,
  t: Translate,
  locale: RegionDisplayLocale = "zh-CN",
): string {
  const check = proxy.lastCheck;
  if (!check) return t("module.proxyUnchecked");
  if (!check.ok) return `❌ ${t("proxy.check.failed")}`;
  return `✅ ${networkCheckSummaryText(check, {
    emptyText: t("table.ipUnchecked"),
    failedText: t("proxy.check.failed"),
    includeFlag: true,
    locale,
  })}`;
}

export function XrayShareLinkField({
  disabled = false,
  onChange,
  t,
  value,
}: {
  disabled?: boolean;
  onChange: (value: string) => void;
  t: Translate;
  value: string;
}) {
  const analysis = useMemo(() => analyzeXrayShareLink(value), [value]);
  const error = value.trim() ? xrayShareLinkError(value, t) : "";
  const summary = analysis.parsed?.summary;

  return (
    <>
      <Field label={t("form.xrayShareLink")} help={t("tips.xrayShareLink")} wide error={error}>
        <textarea
          className="xray-share-link-input"
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          placeholder={t("placeholder.xrayShareLink")}
          rows={3}
          spellCheck={false}
          value={value}
        />
      </Field>
      {summary && (
        <div className="xray-node-summary wide">
          <span>{t("form.xrayNodeSummary")}</span>
          <strong className="mono-cell">
            {describeXrayNode(summary)} · {formatAddress(summary.address)}:{summary.port}
          </strong>
          {summary.remark && <small>{summary.remark}</small>}
          {summary.unsupported && (
            <small className="xray-node-warning">{t(`xray.unsupported.${summary.unsupported}`)}</small>
          )}
          {summary.insecureIgnored && <small className="xray-node-warning">{t("xray.insecureIgnored")}</small>}
          {summary.warnings.map((warning) => (
            <small className="xray-node-warning" key={warning}>
              {warning}
            </small>
          ))}
        </div>
      )}
    </>
  );
}

export function PreProxyField({
  disabled = false,
  excludeId,
  locale,
  onChange,
  proxies,
  t,
  value,
}: {
  disabled?: boolean;
  /** The proxy being edited, which cannot be its own front proxy. */
  excludeId?: string;
  /** Matches the library's check column, so the delay seen there is the delay read here. */
  locale?: RegionDisplayLocale;
  onChange: (proxyId: string) => void;
  proxies: ProxyEntity[];
  t: Translate;
  value: string;
}) {
  // A front proxy with a front proxy of its own is refused at launch, so only one already chosen is listed.
  const candidates = proxies.filter((proxy) => proxy.id !== excludeId && (!proxy.preProxyId || proxy.id === value));
  // The id of a front proxy that was deleted or dropped by its subscription still renders, because it
  // blocks the launch until the operator picks another one or none.
  const stale = value && !candidates.some((proxy) => proxy.id === value);
  const options = [
    { value: "", label: t("form.preProxyNone") },
    ...candidates.map((proxy) => ({
      value: proxy.id,
      label: proxyOptionLabel(proxy, t),
      meta: proxy.preProxyId ? t("form.preProxyChained") : proxyOptionMeta(proxy, t, locale),
    })),
    ...(stale ? [{ value, label: value, meta: t("form.preProxyMissing") }] : []),
  ];
  return (
    <Field label={t("form.preProxy")} help={t("tips.preProxy")} wide>
      <SelectMenu
        disabled={disabled}
        onChange={onChange}
        options={options}
        placeholder={t("form.preProxyNone")}
        value={value}
      />
    </Field>
  );
}

export function IpStrategyField({
  disabled = false,
  onChange,
  t,
  value,
}: {
  disabled?: boolean;
  onChange: (value: XrayIpStrategy) => void;
  t: Translate;
  value: XrayIpStrategy;
}) {
  return (
    <Field label={t("form.ipStrategy")} help={t("tips.ipStrategy")}>
      <SelectMenu<XrayIpStrategy>
        disabled={disabled}
        onChange={onChange}
        options={XRAY_IP_STRATEGIES.map((strategy) => ({ value: strategy, label: t(IP_STRATEGY_LABELS[strategy]) }))}
        placeholder={t("ipStrategy.auto")}
        value={value}
      />
    </Field>
  );
}

function formatAddress(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

/**
 * The inherit option's label. When the entry inherits and the global value is known, the label names what
 * it resolves to; a global "auto" stays described rather than resolved, because the concrete ClientHello
 * then follows the profile's brand, which a proxy editor cannot see.
 */
export function utlsInheritLabel(value: XrayUtlsPreference, globalUtls: XrayUtlsFingerprint | undefined, t: Translate): string {
  if (value !== "" || globalUtls === undefined) return t("utls.inherit");
  return t("utls.inheritResolved", { value: globalUtls === "auto" ? t("utls.inheritAuto") : globalUtls });
}

/**
 * The per-proxy uTLS ClientHello. `""` is "inherit the global setting" and must stay distinct from the
 * explicit "auto" value, which overrides the global setting and follows the profile's brand.
 */
export function UtlsPreferenceField({
  disabled = false,
  globalUtls,
  onChange,
  t,
  value,
}: {
  disabled?: boolean;
  /** The global `xray.utlsFingerprint`, so the inherit option can say what it currently resolves to. */
  globalUtls?: XrayUtlsFingerprint;
  onChange: (value: XrayUtlsPreference) => void;
  t: Translate;
  value: XrayUtlsPreference;
}) {
  const inheritLabel = utlsInheritLabel(value, globalUtls, t);
  return (
    <Field label={t("form.utlsPreference")} help={t("tips.utlsPreference")}>
      <SelectMenu<XrayUtlsPreference>
        disabled={disabled}
        onChange={onChange}
        options={XRAY_UTLS_PREFERENCES.map((preference) => ({
          value: preference,
          label: preference === "" ? inheritLabel : preference === "auto" ? t("xray.utls.auto") : preference,
        }))}
        placeholder={t("utls.inherit")}
        value={value}
      />
    </Field>
  );
}
