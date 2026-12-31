import { useEffect, useEffectEvent, useState } from "react";

import type { TranslationKey } from "../../i18n";
import type { BrowserCoreImportAnalysis, BrowserCoreImportRefusal } from "../../shared/browserCore";
import { browserCorePinIssue } from "../../shared/browserCore";
import type { BrowserCoreChannel } from "../../shared/settings";
import { DialogShell } from "../ui/DialogShell";
import { Field } from "../ui/form-controls";
import { KeyValueList } from "../ui/KeyValueList";


// The server also sends the refusal as an English sentence for direct API consumers; the panel shows
// the translated form instead, and only falls back to that sentence for a code it does not know.
const IMPORT_REFUSAL_KEYS: Record<BrowserCoreImportRefusal, TranslationKey> = {
  "sessions-running": "browserCore.importRefusalSessionsRunning",
  "version-hint-required": "browserCore.importRefusalVersionHint",
  "unverified-package": "browserCore.importRefusalUnverified",
};

// The analysis reports the operation as a token for the API's benefit. It used to reach the panel
// verbatim, so a zh-CN user read "导入类型：reinstall".
const IMPORT_KIND_KEYS: Record<BrowserCoreImportAnalysis["operation"], TranslationKey> = {
  install: "browserCore.importKindInstall",
  upgrade: "browserCore.importKindUpgrade",
  reinstall: "browserCore.importKindReinstall",
  downgrade: "browserCore.importKindDowngrade",
  blocked: "browserCore.importKindBlocked",
};

export type BrowserCoreImportDialogState = {
  filePath: string;
  targetTier?: BrowserCoreImportAnalysis["targetTier"];
  targetChannel?: BrowserCoreChannel;
  versionHint?: string;
  analysis?: BrowserCoreImportAnalysis;
} | null;

export function importStateForVersionHint(current: BrowserCoreImportDialogState, versionHint: string): BrowserCoreImportDialogState {
  return current ? { ...current, versionHint: versionHint.trim(), analysis: undefined } : current;
}

export function importVersionHintNeedsValidation(state: NonNullable<BrowserCoreImportDialogState>, draft: string): boolean {
  return draft.trim() !== (state.analysis?.versionHint ?? state.versionHint ?? "").trim();
}

type AnalyzeImport = (
  filePath: string,
  options?: Partial<Pick<BrowserCoreImportAnalysis, "targetTier" | "targetChannel" | "versionHint">>,
) => Promise<BrowserCoreImportAnalysis>;

/** Analyses the package the dialog names whenever its state holds no verdict yet; returns the last error. */
export function useImportAnalysis({ analyzeImport, setState, state }: {
  analyzeImport: AnalyzeImport;
  setState: React.Dispatch<React.SetStateAction<BrowserCoreImportDialogState>>;
  state: NonNullable<BrowserCoreImportDialogState>;
}): string {
  const [error, setError] = useState("");
  // App hands down new functions on every render, and it re-renders on every poll while a session runs.
  // Neither may restart an analysis: each one reads and hashes the whole archive on the server.
  const requestAnalysis = useEffectEvent(() =>
    analyzeImport(state.filePath, { targetTier: state.targetTier, targetChannel: state.targetChannel, versionHint: state.versionHint }));
  const applyAnalysis = useEffectEvent((analysis: BrowserCoreImportAnalysis) =>
    setState((current) => (current ? { ...current, analysis } : current)));

  useEffect(() => {
    let cancelled = false;
    async function analyze() {
      setError("");
      try {
        const analysis = await requestAnalysis();
        if (!cancelled) applyAnalysis(analysis);
      } catch (analysisError) {
        if (!cancelled) setError((analysisError as Error).message);
      }
    }
    if (!state.analysis) void analyze();
    return () => {
      cancelled = true;
    };
  }, [state.analysis, state.filePath, state.targetChannel, state.targetTier, state.versionHint]);
  return error;
}

export function BrowserCoreImportDialog({
  analyzeImport,
  binaryPathOverride,
  busy,
  close,
  installImport,
  setState,
  state,
  t,
}: {
  analyzeImport: AnalyzeImport;
  binaryPathOverride?: string;
  busy: string;
  close: () => void;
  installImport: (analysis: BrowserCoreImportAnalysis) => Promise<void>;
  setState: React.Dispatch<React.SetStateAction<BrowserCoreImportDialogState>>;
  state: NonNullable<BrowserCoreImportDialogState>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}) {
  const error = useImportAnalysis({ analyzeImport, setState, state });
  const [versionHintDraft, setVersionHintDraft] = useState(state.versionHint ?? state.analysis?.versionHint ?? "");
  // Validating a version keeps it in `state`, which closing drops just the same.
  const [versionHintTyped, setVersionHintTyped] = useState(false);
  const isBusy = busy === "browser-core-import";
  useEffect(() => { setVersionHintDraft(state.versionHint ?? state.analysis?.versionHint ?? ""); }, [state.targetChannel, state.versionHint, state.analysis?.versionHint]);

  const analysis = state.analysis;
  // The channel is chosen by the card that opened this dialog, not here: the panel shows one channel at
  // a time, so a second selector would let the package land in a cache the operator is not looking at.
  const channel = analysis?.targetChannel ?? state.targetChannel ?? "official";
  const needsVersionHint = channel === "private" && Boolean(analysis?.requiresVersionHint || state.versionHint || versionHintDraft);
  const awaitingVersion = analysis?.reasonCode === "version-hint-required";
  const refusalReason = analysis?.reasonCode && IMPORT_REFUSAL_KEYS[analysis.reasonCode]
    ? t(IMPORT_REFUSAL_KEYS[analysis.reasonCode])
    : analysis?.reason ?? "-";
  const hintNeedsValidation = importVersionHintNeedsValidation(state, versionHintDraft);
  const hintInvalid = needsVersionHint && Boolean(browserCorePinIssue(versionHintDraft));
  function validateVersionHint() {
    if (isBusy || browserCorePinIssue(versionHintDraft)) return;
    setState((current) => importStateForVersionHint(current, versionHintDraft));
  }
  return (
    <DialogShell
      actions={
        <>
          <button className="command subtle" disabled={isBusy} onClick={close} type="button">
            {t("actions.cancel")}
          </button>
          <button
            className="command primary"
            disabled={!analysis?.allowed || isBusy || hintNeedsValidation || hintInvalid}
            onClick={() => analysis && void installImport(analysis)}
            type="button"
          >
            {t("browserCore.confirmImport")}
          </button>
        </>
      }
      close={close}
      closeDisabled={isBusy}
      dirty={versionHintTyped}
      labelledBy="browser-core-import-title"
      panelClassName="registry-editor-panel"
      t={t}
      title={t("browserCore.importAnalysis")}
    >
      {error && <div className="inline-error">{error}</div>}
      {binaryPathOverride && (
        <div className="inline-error">{t("browserCore.importOverrideWarning", { path: binaryPathOverride })}</div>
      )}
      {!analysis && !error && <div className="preflight-empty">{t("browserCore.analyzeImport")}</div>}
      {needsVersionHint && <Field
        label={t("browserCore.importFullVersion")}
        help={t("browserCore.importFullVersionHelp", { version: analysis?.embeddedVersion ?? "-" })}
        wide
      >
        <div className="inline-file-row no-picker">
          <input
            aria-label={t("browserCore.importFullVersion")}
            value={versionHintDraft}
            onChange={(event) => {
              setVersionHintDraft(event.target.value);
              setVersionHintTyped(Boolean(event.target.value.trim()));
            }}
            disabled={isBusy}
            placeholder={analysis?.embeddedVersion ? `${analysis.embeddedVersion}.…` : undefined}
            aria-invalid={hintInvalid && Boolean(versionHintDraft) || undefined}
          />
          <button className="command" disabled={isBusy || hintInvalid || !versionHintDraft.trim()} onClick={validateVersionHint} type="button">{t("browserCore.importValidateVersion")}</button>
        </div>
        {hintNeedsValidation && !hintInvalid && <span className="input-hint">{t("browserCore.importVersionNeedsValidation")}</span>}
      </Field>}
      {analysis && (
        <div className="settings-stack no-padding">
          <div className={analysis.allowed ? "settings-status-line enabled" : awaitingVersion ? "settings-status-line warning" : "inline-error"}>
            <strong>
              {analysis.allowed
                ? t("browserCore.importAllowed", {
                  operation: IMPORT_KIND_KEYS[analysis.operation]
                    ? t(IMPORT_KIND_KEYS[analysis.operation])
                    : analysis.operation,
                })
                : awaitingVersion ? refusalReason : t("browserCore.importBlocked", { reason: refusalReason })}
            </strong>
            {analysis.currentVersion && analysis.importedVersion && (
              <span>{t("browserCore.importVersionChange", { current: analysis.currentVersion, next: analysis.importedVersion })}</span>
            )}
          </div>
          <KeyValueList
            items={[
              { label: t("browserCore.importZipPath"), value: analysis.filePath, mono: true },
              { label: t("form.platform"), value: analysis.platform },
              { label: t("form.version"), value: analysis.importedVersion ?? analysis.embeddedVersion ?? "-" },
              { label: t("browserCore.tier"), value: t(analysis.targetTier === "pro" ? "browserCore.tierPro" : "browserCore.tierFree") },
              { label: t("browserCore.channel"), value: t(channel === "private" ? "browserCore.channelPrivate" : "browserCore.channelOfficial") },
              { label: "SHA-256", value: analysis.sha256, mono: true },
              { label: t("form.cache"), value: analysis.targetCacheDir ?? "-", mono: true },
            ]}
          />
        </div>
      )}
    </DialogShell>
  );
}
