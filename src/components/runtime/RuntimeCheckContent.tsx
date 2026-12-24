import { CircleAlert, CircleCheck, Settings2 } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import { binaryPathOverrideFrom, browserCoreLicenseIssue, type BrowserCoreInfo } from "../../shared/browserCore";
import { StatusPill } from "../ui/StatusPill";

export type RuntimeCheckBinaryInfo = {
  installed: boolean;
  licenseRequired?: boolean;
  licenseValid?: boolean;
  version: string;
  core?: BrowserCoreInfo;
};

export function RuntimeCheckContent({
  binaryInfo,
  browserCoreMissing,
  openBrowserCoreSettings,
  t,
}: {
  binaryInfo: RuntimeCheckBinaryInfo | null;
  browserCoreMissing: boolean;
  openBrowserCoreSettings: () => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}) {
  const core = binaryInfo?.core;
  const licenseApplies = core?.licensePolicy !== "not-applicable" && core?.channel !== "private";
  const licenseIssue = licenseApplies ? browserCoreLicenseIssue(binaryInfo) : undefined;
  const license = core?.license;
  const unverified = licenseApplies && core?.channelMode !== "offline" && !binaryPathOverrideFrom(core?.env ?? []) && Boolean(license?.active && license.valid !== true);
  const unavailable = browserCoreMissing || Boolean(licenseIssue) || unverified;
  const coreStatusValue = licenseIssue
    ? t(licenseIssue === "required" ? "browserCore.licenseRequiredShort" : "browserCore.licenseInvalidShort")
    : unverified ? t(license?.checkedAt ? "browserCore.licensePlanUnknown" : "browserCore.licensePlanValidating")
    : browserCoreMissing ? t("browserCore.missingShort") : t("browserCore.launchReady");
  const StatusIcon = unavailable ? CircleAlert : CircleCheck;
  return (
    <section className="module-surface runtime-check-page">
      <div className={`runtime-check-hero ${unavailable ? "missing" : "ready"}`}>
        <span className="runtime-check-hero-icon">
          <StatusIcon size={18} aria-hidden="true" />
        </span>
        <div className="runtime-check-hero-copy">
          <div className="runtime-check-hero-title-row">
            <strong>CloakBrowser Chromium</strong>
            <StatusPill tone={licenseIssue || browserCoreMissing ? "error" : unverified ? "warning" : "running"}>{coreStatusValue}</StatusPill>
          </div>
          {unverified && license?.checkedAt && <small>{t("browserCore.licenseCheckUnavailable")}</small>}
          {!browserCoreMissing && binaryInfo?.version && (
            <div className="runtime-check-hero-meta">
              <span>{t("browserCore.installedVersion")}</span>
              <strong>{binaryInfo.version}</strong>
            </div>
          )}
        </div>
        <div className="row-actions">
          <button className="command primary" onClick={openBrowserCoreSettings} type="button">
            <Settings2 size={17} aria-hidden="true" />
            {licenseIssue ? t("preflightItem.action.configureLicense") : t("browserCore.openSettings")}
          </button>
        </div>
      </div>
    </section>
  );
}
