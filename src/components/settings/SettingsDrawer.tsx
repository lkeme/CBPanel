import type { TranslationKey } from "../../i18n";
import type { BinaryInfo, BrowserCorePrivateRelease } from "../../shared/browserCore";
import type { XrayEngineStatus } from "../../shared/entities";
import type { GithubMirrorProbeResponse } from "../../shared/githubMirror";
import {
  type AppSettings,
  type AppSettingsPatch,
  type BrowserCoreTierMode,
  type DesktopCloseBehavior,
  type DesktopRuntimeInfo,
  normalizeSettings,
} from "../../shared/settings";
import type { AboutContentProps } from "../about/AboutContent";
import { AboutTab } from "../about/AboutTab";
import { BrowserCoreSettingsPanel } from "./BrowserCoreSettingsPanel";
import { NetworkSettingsPanel } from "./NetworkSettingsPanel";
import { CopyButton } from "../ui/CopyButton";
import { DraftInput } from "../ui/DraftInput";
import { Drawer, Field, InfoTip, NumberField, Segmented, ToggleField } from "../ui/form-controls";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { Cpu, Download, Globe, Info, SlidersHorizontal, Trash2, Upload, Wrench } from "lucide-react";
import type { MouseEvent } from "react";
import { toast } from "sonner";

export type SettingsTab = "general" | "network" | "browserCore" | "advanced" | "about";

export function SettingsDrawer({
  binaryInfo,
  busy,
  cancelBrowserCoreOperation,
  cancelXrayOperation,
  activateCoreChannel,
  checkBrowserCoreUpdate,
  checkGithubMirrors,
  checkXrayUpdate,
  close,
  clearBinaryCache,
  importBrowserCoreZip,
  exportAppBackup,
  activeTab,
  onTabChange,
  installBinary,
  installXray,
  restoreAppBackup,
  openRuntimeCheck,
  requestAdvancedWebEntry,
  pruneBrowserData = async () => {},
  runtime,
  settings,
  saveSettings,
  t,
  updateBinary,
  loadPrivateReleases,
  testPrivateRepository,
  installPrivateVersion,
  clearPrivateToken,
  hasActiveSessions = false,
  xrayStatus = null,
  about,
}: {
  binaryInfo: BinaryInfo | null;
  busy: string;
  cancelBrowserCoreOperation: () => Promise<void>;
  cancelXrayOperation?: () => Promise<void>;
  activateCoreChannel?: (channel: "official" | "private", mode: "online" | "offline", expectedVersion?: string) => Promise<void>;
  checkBrowserCoreUpdate: () => Promise<void>;
  checkGithubMirrors: (customGithubMirrorPrefix: string) => Promise<GithubMirrorProbeResponse>;
  checkXrayUpdate?: () => Promise<unknown>;
  close: () => void;
  clearBinaryCache: () => Promise<void>;
  exportAppBackup: () => Promise<void>;
  importBrowserCoreZip: (
    filePath: string,
    options?: { targetTier?: BrowserCoreTierMode; targetChannel?: "official" | "private" },
  ) => void;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  installBinary: () => Promise<void>;
  installXray?: () => Promise<unknown>;
  openRuntimeCheck: () => void;
  requestAdvancedWebEntry: () => void;
  pruneBrowserData?: () => Promise<void>;
  restoreAppBackup: () => Promise<void>;
  runtime: DesktopRuntimeInfo | null;
  settings: AppSettings;
  saveSettings: (patch: AppSettingsPatch) => Promise<void>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  updateBinary: () => Promise<void>;
  loadPrivateReleases?: (repositoryUrl?: string) => Promise<BrowserCorePrivateRelease[]>;
  testPrivateRepository?: (repositoryUrl: string, token?: string) => Promise<{ configured?: boolean; repositoryUrl?: string }>;
  installPrivateVersion?: (version?: string, source?: { repositoryUrl?: string; releaseId?: number }) => Promise<void>;
  clearPrivateToken?: () => Promise<void>;
  hasActiveSessions?: boolean;
  xrayStatus?: XrayEngineStatus | null;
  /** Everything the About tab renders, gathered by the workbench so the drawer stays presentational. */
  about: Omit<AboutContentProps, "renderMark" | "t">;
}) {
  const normalized = normalizeSettings(settings);
  function setAdvancedWebEntry(advancedWebEntry: boolean) {
    if (advancedWebEntry && !normalized.desktop.advancedWebEntry) {
      requestAdvancedWebEntry();
      return;
    }
    void saveSettings({ desktop: { ...normalized.desktop, advancedWebEntry } });
  }

  const maintenanceUrl = advancedWebEntryUrl(runtime);
  // The desktop shell grants no generic "open URL" permission, so a plain link does nothing there.
  function openMaintenanceEntry(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    void about.openSidecarEndpoint(runtime?.api.port).catch(() => toast.error(t("browserCore.openLinkFailed")));
  }

  return (
    <Drawer title={t("nav.settings")} close={close} t={t}>
      <Tabs value={activeTab} onValueChange={(tab) => onTabChange(tab as SettingsTab)} className="settings-tabs">
        <TabsList className="settings-tab-list" aria-label={t("settings.sections")}>
          <TabsTrigger value="general">
            <SlidersHorizontal size={15} aria-hidden="true" />
            {t("settings.general")}
          </TabsTrigger>
          <TabsTrigger value="network">
            <Globe size={15} aria-hidden="true" />
            {t("settings.network")}
          </TabsTrigger>
          <TabsTrigger value="browserCore">
            <Cpu size={15} aria-hidden="true" />
            {t("settings.browserCore")}
          </TabsTrigger>
          <TabsTrigger value="advanced">
            <Wrench size={15} aria-hidden="true" />
            {t("settings.advanced")}
          </TabsTrigger>
          <TabsTrigger value="about">
            <Info size={15} aria-hidden="true" />
            {t("about.title")}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="motion-tab-content">
          <div className="settings-stack no-padding">
            <section className="settings-section">
              <h2>{t("settings.appPreferences")}</h2>
              <Field label={t("settings.language")}>
                <Segmented
                  value={normalized.appearance.language}
                  options={[
                    { value: "system", label: t("settings.system") },
                    { value: "zh-CN", label: t("settings.language.zhCN") },
                    { value: "en-US", label: t("settings.language.enUS") },
                  ]}
                  onChange={(language) => void saveSettings({ appearance: { ...normalized.appearance, language } })}
                />
              </Field>
              {runtime?.shell === "desktop" && runtime.platform === "windows" && (
                <Field label={t("settings.closeBehavior")}>
                  <Segmented<DesktopCloseBehavior>
                    value={normalized.desktop.closeBehavior}
                    options={[
                      { value: "ask", label: t("settings.closeBehavior.ask") },
                      { value: "tray", label: t("settings.closeBehavior.tray") },
                      { value: "quit", label: t("settings.closeBehavior.quit") },
                    ]}
                    onChange={(closeBehavior) =>
                      void saveSettings({
                        desktop: { ...normalized.desktop, closeBehavior },
                      })
                    }
                  />
                </Field>
              )}
            </section>
            <section className="settings-section">
              <h2>{t("settings.themeDisplay")}</h2>
              <Field label={t("settings.theme")}>
                <Segmented
                  value={normalized.appearance.theme}
                  options={[
                    { value: "system", label: t("settings.system") },
                    { value: "light", label: t("settings.light") },
                    { value: "dark", label: t("settings.dark") },
                  ]}
                  onChange={(theme) => void saveSettings({ appearance: { ...normalized.appearance, theme } })}
                />
              </Field>
              <Field label={t("settings.density")}>
                <Segmented
                  value={normalized.appearance.density}
                  options={[
                    { value: "compact", label: t("settings.compact") },
                    { value: "comfortable", label: t("settings.comfortable") },
                  ]}
                  onChange={(density) => void saveSettings({ appearance: { ...normalized.appearance, density } })}
                />
              </Field>
            </section>
            <section className="settings-section">
              <h2>{t("settings.fonts")}</h2>
              <Field label={t("settings.uiFont")}>
                <DraftInput
                  value={normalized.appearance.uiFontFamily}
                  onCommit={(uiFontFamily) => void saveSettings({ appearance: { ...normalized.appearance, uiFontFamily } })}
                />
              </Field>
              <Field label={t("settings.monoFont")}>
                <DraftInput
                  value={normalized.appearance.monoFontFamily}
                  onCommit={(monoFontFamily) => void saveSettings({ appearance: { ...normalized.appearance, monoFontFamily } })}
                />
              </Field>
              <div className="settings-number-grid">
                <NumberField
                  label={t("settings.baseFontSize")}
                  value={normalized.appearance.baseFontSize}
                  min={12}
                  max={22}
                  onChange={(baseFontSize) => void saveSettings({ appearance: { ...normalized.appearance, baseFontSize } })}
                />
                <NumberField
                  label={t("settings.tableFontSize")}
                  value={normalized.appearance.tableFontSize}
                  min={11}
                  max={20}
                  onChange={(tableFontSize) => void saveSettings({ appearance: { ...normalized.appearance, tableFontSize } })}
                />
                <NumberField
                  label={t("settings.codeFontSize")}
                  value={normalized.appearance.codeFontSize}
                  min={11}
                  max={20}
                  onChange={(codeFontSize) => void saveSettings({ appearance: { ...normalized.appearance, codeFontSize } })}
                />
              </div>
            </section>
          </div>
        </TabsContent>

        <TabsContent value="network" className="motion-tab-content">
          <NetworkSettingsPanel
            busy={busy}
            cancelXrayOperation={cancelXrayOperation}
            checkGithubMirrors={checkGithubMirrors}
            checkXrayUpdate={checkXrayUpdate}
            installXray={installXray}
            saveSettings={saveSettings}
            settings={normalized}
            t={t}
            xrayStatus={xrayStatus}
          />
        </TabsContent>

        <TabsContent value="browserCore" className="motion-tab-content">
          <BrowserCoreSettingsPanel
            binaryInfo={binaryInfo}
            busy={busy}
            activateCoreChannel={activateCoreChannel}
            cancelBrowserCoreOperation={cancelBrowserCoreOperation}
            checkBrowserCoreUpdate={checkBrowserCoreUpdate}
            clearBinaryCache={clearBinaryCache}
            importBrowserCoreZip={importBrowserCoreZip}
            installBinary={installBinary}
            openRuntimeCheck={openRuntimeCheck}
            saveSettings={saveSettings}
            settings={normalized}
            t={t}
            updateBinary={updateBinary}
            loadPrivateReleases={loadPrivateReleases}
            testPrivateRepository={testPrivateRepository}
            installPrivateVersion={installPrivateVersion}
            clearPrivateToken={clearPrivateToken}
            hasActiveSessions={hasActiveSessions}
          />
        </TabsContent>

        <TabsContent value="advanced" className="motion-tab-content">
          <div className="settings-stack no-padding">
            <section className="settings-section">
              <div className="settings-section-title-with-tip">
                <h2>{t("appBackup.title")}</h2>
                <InfoTip text={t("appBackup.help")} />
              </div>
              <div className="settings-action-row">
                <button className="command" disabled={busy === "app-backup-export"} onClick={() => void exportAppBackup()} type="button">
                  <Download size={15} />
                  {t("appBackup.export")}
                </button>
                <button className="command danger subtle" disabled={busy === "app-backup-restore"} onClick={() => void restoreAppBackup()} type="button">
                  <Upload size={15} />
                  {t("appBackup.restore")}
                </button>
              </div>
            </section>
            <section className="settings-section">
              <h2>{t("settings.maintenanceEntry")}</h2>
              <ToggleField
                label={t("settings.advancedWebEntry")}
                checked={normalized.desktop.advancedWebEntry}
                onChange={setAdvancedWebEntry}
              />
              {normalized.desktop.advancedWebEntry && (
                <div className="settings-status-address">
                  <span>{t("settings.advancedWebAddress")}</span>
                  <a href={maintenanceUrl} target="_blank" rel="noreferrer" onClick={openMaintenanceEntry}>
                    {maintenanceUrl}
                  </a>
                  <CopyButton value={maintenanceUrl} t={t} />
                </div>
              )}
            </section>
            {/* A permanent delete is maintenance, not status: it used to sit in the middle of the system
                view, where every other control is read-only. */}
            <section className="settings-section">
              <div className="settings-section-title-with-tip">
                <h2>{t("settings.browserDataMaintenance")}</h2>
                <InfoTip text={t("confirm.pruneBrowserData")} />
              </div>
              <div className="settings-action-row">
                <button className="command danger subtle" disabled={busy === "browser-data-prune"} onClick={() => void pruneBrowserData()} type="button">
                  <Trash2 size={15} />
                  {t("actions.pruneBrowserData")}
                </button>
              </div>
            </section>
          </div>
        </TabsContent>

        <TabsContent value="about" className="motion-tab-content">
          <AboutTab {...about} t={t} />
        </TabsContent>

        {busy === "settings" && <div className="result-line">{t("status.saving")}</div>}
      </Tabs>
    </Drawer>
  );
}

function advancedWebEntryUrl(runtime: DesktopRuntimeInfo | null): string {
  if (runtime?.shell === "desktop" && runtime.api.port > 0) {
    return `http://${runtime.api.host || "127.0.0.1"}:${runtime.api.port}`;
  }
  return window.location.origin;
}
