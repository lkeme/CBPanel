import { invoke } from "@tauri-apps/api/core";
import { useEffect, useEffectEvent } from "react";

import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import type { TranslationKey } from "../i18n";
import type { DesktopCloseBehavior } from "../shared/settings";

export type DesktopShellAction = "open" | "settings" | "close" | "quit";

/** What a close or quit request leads to. */
export type DesktopExitPlan = "confirm-running" | "hide" | "quit" | "choose";

// Saving a setting must not decide whether the app can be closed: the server may be what is broken.
const SETTINGS_SAVE_LIMIT_MS = 2_000;

export function planDesktopExit({
  action,
  closeBehavior,
  runtimeFailed,
  sessionsActive,
}: {
  action: "close" | "quit";
  closeBehavior: DesktopCloseBehavior;
  runtimeFailed: boolean;
  sessionsActive: boolean;
}): DesktopExitPlan {
  if (sessionsActive) return "confirm-running";
  // Without its server there is nothing to keep running in the tray and no way to save an answer.
  if (action === "quit" || runtimeFailed) return "quit";
  if (closeBehavior === "tray") return "hide";
  return closeBehavior === "quit" ? "quit" : "choose";
}

/**
 * The one place that decides what closing the desktop app does.
 *
 * The title bar's button calls `closeDesktopWindow` directly. Every other route — Alt+F4, the taskbar, a
 * native close button, the tray's and the macOS menu's Quit — is held back by the shell and arrives here
 * as an event. The shell expects an acknowledgement and offers to quit by itself when none comes, so a
 * page that hangs cannot keep the app open.
 */
export function useDesktopCloseActions({
  closeBehavior,
  confirmDraftDiscard,
  enabled,
  hasUnsavedDraft,
  openSettings,
  runtimeFailed,
  saveCloseBehavior,
  sessionsActive,
  setConfirmDialog,
  settingsSaved,
  t,
}: {
  closeBehavior: DesktopCloseBehavior;
  /** Asks before an environment that was never saved is lost, then calls `proceed`. */
  confirmDraftDiscard: (proceed: () => void) => void;
  enabled: boolean;
  hasUnsavedDraft: () => boolean;
  openSettings: () => void;
  runtimeFailed: boolean;
  saveCloseBehavior: (closeBehavior: DesktopCloseBehavior) => Promise<void>;
  sessionsActive: boolean;
  setConfirmDialog: (dialog: ConfirmDialogState) => void;
  settingsSaved: () => Promise<void>;
  t: (key: TranslationKey) => string;
}): { closeDesktopWindow: () => void } {
  function hideWindowToTray() {
    runDesktopCommand("cbpanel_window_hide_to_tray");
  }

  function quitDesktopApp() {
    const quit = () => runDesktopCommand("cbpanel_app_quit");
    if (!hasUnsavedDraft()) {
      quit();
      return;
    }
    runDesktopCommand("cbpanel_window_show");
    confirmDraftDiscard(quit);
  }

  function confirmRunningSessions() {
    setConfirmDialog({
      title: t("tray.closeRunningTitle"),
      body: t("tray.closeRunningBody"),
      confirmLabel: t("tray.hideToTray"),
      cancelLabel: t("actions.cancel"),
      dangerLabel: t("tray.quitApp"),
      busyKey: "window-close",
      onConfirm: async () => {
        hideWindowToTray();
        setConfirmDialog(null);
      },
      onDanger: async () => {
        setConfirmDialog(null);
        quitDesktopApp();
      },
    });
  }

  function chooseCloseBehavior() {
    setConfirmDialog({
      title: t("tray.closeChoiceTitle"),
      body: t("tray.closeChoiceBody"),
      confirmLabel: t("actions.confirm"),
      hideCancel: true,
      showCloseButton: true,
      // Not "settings": a save the server never answers would disable every answer.
      busyKey: "window-close",
      choice: {
        defaultValue: "tray",
        footerNote: t("tray.closeChoiceFootnote"),
        options: [
          {
            value: "tray",
            label: t("tray.hideToTray"),
          },
          {
            value: "quit",
            label: t("tray.quitApp"),
          },
        ],
      },
      onConfirm: async ({ choice }) => {
        setConfirmDialog(null);
        const chosen = choice === "quit" ? "quit" : "tray";
        await atMost(saveCloseBehavior(chosen), SETTINGS_SAVE_LIMIT_MS);
        if (chosen === "quit") quitDesktopApp();
        else hideWindowToTray();
      },
    });
  }

  function exitDesktop(action: "close" | "quit") {
    const plan = planDesktopExit({ action, closeBehavior, runtimeFailed, sessionsActive });
    if (plan === "quit") {
      quitDesktopApp();
      return;
    }
    if (plan === "hide") {
      void atMost(settingsSaved(), SETTINGS_SAVE_LIMIT_MS).then(hideWindowToTray);
      return;
    }
    // Closing from the taskbar reaches a minimized window, where the question would stay unseen.
    runDesktopCommand("cbpanel_window_show");
    if (plan === "confirm-running") confirmRunningSessions();
    else chooseCloseBehavior();
  }

  // The listener below outlives many renders, and what it does depends on the current sessions.
  const handleShellAction = useEffectEvent((action: DesktopShellAction) => {
    if (action === "settings") openSettings();
    if (action !== "close" && action !== "quit") return;
    runDesktopCommand("cbpanel_close_request_received");
    exitDesktop(action);
  });

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<{ action: DesktopShellAction }>("cbpanel-tray-action", (event) => {
          if (!disposed) handleShellAction(event.payload.action);
        }),
      )
      .then((cleanup) => {
        if (disposed) {
          cleanup();
          return;
        }
        unlisten = cleanup;
        // Until now the shell closes the window without asking, since nobody would answer.
        runDesktopCommand("cbpanel_close_listener_ready", { ready: true });
      })
      .catch((error) => console.warn("Tauri tray listener failed", error));
    return () => {
      disposed = true;
      if (!unlisten) return;
      runDesktopCommand("cbpanel_close_listener_ready", { ready: false });
      unlisten();
    };
  }, [enabled]);

  return { closeDesktopWindow: () => exitDesktop("close") };
}

function runDesktopCommand(command: string, args?: Record<string, unknown>) {
  try {
    void invoke(command, args).catch((error) => console.warn("Tauri desktop command failed", error));
  } catch (error) {
    console.warn("Tauri desktop command failed", error);
  }
}

async function atMost(work: Promise<void>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, milliseconds);
    }),
  ]);
  clearTimeout(timer);
}
