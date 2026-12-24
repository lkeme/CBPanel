import { type Dispatch, type SetStateAction, useEffect, useEffectEvent, useRef, useState } from "react";

import type { TranslationKey } from "../i18n";
import { api, errorMessage } from "../lib/apiClient";
import { type AppUpdateCheck, resolveAppUpdateCheck } from "../shared/appUpdate";
import type { PanelState } from "../shared/profile";
import { mergeSettings } from "../shared/settings";

const APP_UPDATE_INTERVAL_MS = 60 * 60 * 1000;

export function useAppUpdateActions({
  autoCheckEnabled,
  aboutOpen,
  currentVersion,
  lastCheck,
  setState,
  t,
  toast,
}: {
  autoCheckEnabled: boolean;
  aboutOpen: boolean;
  currentVersion: string | undefined;
  lastCheck: AppUpdateCheck | undefined;
  setState: Dispatch<SetStateAction<PanelState | null>>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  toast: (kind: "success" | "error" | "info", text: string) => void;
}) {
  const appUpdateCheck = resolveAppUpdateCheck(lastCheck, currentVersion);
  const [checking, setChecking] = useState(false);
  const inFlight = useRef(false);

  async function checkAppUpdate(options: { silent?: boolean } = {}): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    try {
      const check = await api<AppUpdateCheck>("/api/app-update/check", { method: "POST" });
      setState((current) => current
        ? { ...current, settings: mergeSettings(current.settings, { appUpdate: { lastUpdateCheck: check } }) }
        : current);
      if (check.error) {
        if (!options.silent) toast("error", t("about.update.error", { message: check.error }));
      } else if (check.updateAvailable && check.latestVersion) {
        if (!options.silent || check.latestVersion !== lastCheck?.latestVersion) {
          toast("info", t("about.update.available", { version: check.latestVersion }));
        }
      } else if (!options.silent) {
        toast("success", t("about.update.upToDate"));
      }
    } catch (error) {
      if (!options.silent) toast("error", errorMessage(error));
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }

  const refresh = useEffectEvent(() => {
    void checkAppUpdate({ silent: true });
  });

  // Check on startup and reconnect, and keep checking even if an update is already available.
  useEffect(() => {
    if (!autoCheckEnabled) return;
    refresh();
    const timer = window.setInterval(refresh, APP_UPDATE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoCheckEnabled]);

  useEffect(() => {
    if (autoCheckEnabled && aboutOpen) refresh();
  }, [autoCheckEnabled, aboutOpen]);

  return { appUpdateCheck, checking, checkAppUpdate };
}
