import type { Locale, TranslationKey } from "../../i18n";
import {
  type BrowserProfile,
  type ProxySettings,
  buildProxyUrl,
  proxyUrlFromParts,
} from "../../shared/profile";
import { parseProxyUrlText } from "../../shared/proxyUrlText";
import type { BrowserEnvironment, ProxyEntity, XrayEngineStatus } from "../../shared/entities";
import type { XrayNativeProxyRouting } from "../../shared/settings";
import { pendingProxyRemoval, proxyRemovalText } from "../../shared/proxyRemoval";
import { detectXrayShareLinkProtocol, type XrayUtlsFingerprint } from "../../shared/xray";
import { Field, Segmented } from "../ui/form-controls";
import { Switch } from "../ui/switch";
import { EnhancedProxyRow } from "./ProfileEditorAdvancedPanels";
import { ManagedProxyPicker, ManualProxyFields, ProxyCheckPanel, type ProxySourceMode } from "./ProfileEditorProxyFields";
import { type ProxyUrlInput, proxyUrlFieldError, proxyUrlFieldText, proxyUrlKey } from "./proxyEditorState";

export function ProfileEditorProxyTab({
  copyManagedProxyToLocal,
  draft,
  environments,
  setDraft,
  setDraftProxyLibraryId,
  setDraftProxyLocal,
  setProxyUrlInput,
  busy,
  globalUtlsFingerprint,
  localProxyDraftIds,
  locale,
  proxies,
  proxyLibraryDraftIds,
  proxyCheck,
  proxyUrlInput,
  checkProxy,
  installXray,
  nativeProxyRouting,
  resolveProxyGeoip,
  saveDraftProxyToLibrary,
  t,
  xrayStatus,
}: {
  copyManagedProxyToLocal: () => void;
  draft: BrowserProfile;
  environments: BrowserEnvironment[];
  globalUtlsFingerprint?: XrayUtlsFingerprint;
  installXray?: () => Promise<unknown>;
  nativeProxyRouting?: XrayNativeProxyRouting;
  xrayStatus?: XrayEngineStatus | null;
  setDraft: (draft: BrowserProfile) => void;
  setDraftProxyLibraryId: (draftId: string, proxyId: string) => void;
  setDraftProxyLocal: (draftId: string) => void;
  setProxyUrlInput: (input: ProxyUrlInput) => void;
  busy: string;
  localProxyDraftIds: Set<string>;
  /** The display locale, so a library check summary matches the proxy table's column. */
  locale: Locale;
  proxies: ProxyEntity[];
  proxyLibraryDraftIds: Record<string, string>;
  proxyCheck: string;
  proxyUrlInput: ProxyUrlInput;
  checkProxy: () => Promise<void>;
  resolveProxyGeoip: () => Promise<void>;
  saveDraftProxyToLibrary: () => Promise<void>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}) {
  const environmentProxyId = environments.find((environment) => environment.id === draft.id)?.proxyId ?? "";
  const forcedLocal = localProxyDraftIds.has(draft.id);
  const selectedLibraryProxyId = forcedLocal ? "" : proxyLibraryDraftIds[draft.id] || environmentProxyId;
  const proxyMode: ProxySourceMode = selectedLibraryProxyId ? "managed" : "local";
  // The raw URL field is typed text, not a projection of the proxy: rebuilding it from the draft would
  // overwrite anything the parser could not represent (a half-typed host, a scheme it rejects) and move
  // the caret. `proxyUrlInput` carries such text for as long as the proxy it was typed over stays put.
  const proxyUrlError = proxyUrlFieldError(draft, proxyUrlInput, t);
  const proxyUrlText = proxyUrlFieldText(draft, proxyUrlInput);

  const applyManagedProxy = (proxyId: string) => {
    const proxy = proxies.find((item) => item.id === proxyId);
    if (!proxy || proxy.status === "disabled") return;
    setDraftProxyLibraryId(draft.id, proxyId);
    setProxyUrlInput(null);
    setDraft({
      ...draft,
      proxy: {
        ...draft.proxy,
        enabled: true,
        raw: "",
        scheme: proxy.scheme,
        host: proxy.host,
        port: proxy.port,
        username: proxy.username,
        password: proxy.password,
        bypass: proxy.bypass,
        shareLink: proxy.shareLink,
        preProxyId: proxy.preProxyId,
        ipStrategy: proxy.ipStrategy,
        utlsFingerprint: proxy.utlsFingerprint,
      },
    });
  };
  const proxyEnabled = draft.proxy.enabled;
  const removal = pendingProxyRemoval(draft.proxy);
  const removalText = removal && proxyRemovalText(removal);
  const setProxyEnabled = (enabled: boolean) => {
    if (!enabled) setDraftProxyLocal(draft.id);
    setDraft({ ...draft, proxy: { ...draft.proxy, enabled } });
  };
  const usingManagedProxy = proxyEnabled && proxyMode === "managed";
  const currentProxyUrl = buildProxyUrl(draft.proxy) ?? "";
  const canSaveProxyToLibrary = proxyEnabled && !usingManagedProxy && !proxyUrlError && Boolean(currentProxyUrl);
  const updateProxyParts = (patch: Partial<ProxySettings>) => {
    const nextProxy = { ...draft.proxy, ...patch, raw: "" };
    const nextRaw = proxyUrlFromParts(nextProxy);
    setProxyUrlInput(null);
    setDraft({
      ...draft,
      proxy: {
        ...nextProxy,
        raw: nextRaw,
      },
    });
  };
  const updateProxyRaw = (value: string) => {
    // A node link pasted into the URL field is the most natural way to reach for the engine: switch the
    // scheme instead of rejecting it as an invalid proxy URL.
    const shareProtocol = detectXrayShareLinkProtocol(value);
    if (shareProtocol && shareProtocol !== "socks" && shareProtocol !== "http") {
      setProxyUrlInput(null);
      setDraft({
        ...draft,
        proxy: { ...draft.proxy, scheme: "xray", shareLink: value.trim(), raw: "", host: "", port: "", username: "", password: "" },
      });
      return;
    }
    if (!value.trim()) {
      setProxyUrlInput(null);
      setDraft({
        ...draft,
        proxy: {
          ...draft.proxy,
          raw: "",
          host: "",
          port: "",
          username: "",
          password: "",
        },
      });
      return;
    }
    const parsed = parseProxyUrlText(value, draft.proxy.scheme);
    const next = parsed ? { ...draft, proxy: { ...draft.proxy, ...parsed.parts, raw: parsed.raw } } : draft;
    setProxyUrlInput({ key: proxyUrlKey(next), text: value });
    if (parsed) setDraft(next);
  };

  return (
    <div className="editor-grid">
      {/* The master switch sits at the right of the source row: one glance reads source plus state. */}
      <div className="proxy-source-row wide">
        <Field label={t("form.proxySource")}>
          <Segmented<ProxySourceMode>
            value={proxyMode}
            options={[
              { value: "local", label: t("form.proxyLocal") },
              { value: "managed", label: t("form.proxyLibrary") },
            ]}
            onChange={(mode) => {
              if (mode === "local") {
                setDraftProxyLocal(draft.id);
                return;
              }
              const nextProxyId = selectedLibraryProxyId || proxies.find((proxy) => proxy.status !== "disabled")?.id;
              if (nextProxyId) applyManagedProxy(nextProxyId);
            }}
          />
        </Field>
        <span className="proxy-source-toggle">
          <Switch
            aria-label={t("form.proxyEnabled")}
            checked={proxyEnabled}
            className="toggle-switch"
            onCheckedChange={setProxyEnabled}
          />
        </span>
      </div>
      {removalText && (
        <div className="proxy-engine-line wide" role="alert">
          <small>{t(removalText.key, removalText.params)}</small>
          <button className="command subtle" onClick={() => setProxyEnabled(false)} type="button">
            {t("proxy.removed.useDirect")}
          </button>
        </div>
      )}
      {proxyMode === "managed" && (
        <ManagedProxyPicker
          applyManagedProxy={applyManagedProxy}
          locale={locale}
          proxies={proxies}
          proxyEnabled={proxyEnabled}
          selectedLibraryProxyId={selectedLibraryProxyId}
          t={t}
        />
      )}
      <ManualProxyFields
        draft={draft}
        globalUtlsFingerprint={globalUtlsFingerprint}
        locale={locale}
        proxies={proxies}
        proxyEnabled={proxyEnabled}
        proxyUrlError={proxyUrlError}
        proxyUrlText={proxyUrlText}
        t={t}
        updateProxyParts={updateProxyParts}
        updateProxyRaw={updateProxyRaw}
        usingManagedProxy={usingManagedProxy}
      />
      {/* Enhanced proxy and its follow-up checks are one action row: the mode switch leads, the
          buttons trail on the same line. The grid cell's own padding keeps it clear of the
          fieldset above, so no extra divider is drawn here. */}
      <div className="proxy-action-row wide">
        <EnhancedProxyRow draft={draft} setDraft={setDraft} t={t} />
        <ProxyCheckPanel
          busy={busy}
          canSaveProxyToLibrary={canSaveProxyToLibrary}
          checkProxy={checkProxy}
          copyManagedProxyToLocal={copyManagedProxyToLocal}
          currentProxyUrl={currentProxyUrl}
          draft={draft}
          installXray={installXray}
          nativeProxyRouting={nativeProxyRouting}
          proxyEnabled={proxyEnabled}
          xrayStatus={xrayStatus}
          proxyUrlError={proxyUrlError}
          resolveProxyGeoip={resolveProxyGeoip}
          saveDraftProxyToLibrary={saveDraftProxyToLibrary}
          t={t}
          usingManagedProxy={usingManagedProxy}
        />
      </div>
      {proxyCheck && <div className="result-line wide">{proxyCheck}</div>}
    </div>
  );
}
