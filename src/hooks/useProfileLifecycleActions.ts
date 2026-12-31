import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";

import type { Locale, TranslationKey } from "../i18n";
import { preflightToastMessage } from "../components/profiles/ProfileDetails";
import { hasUnsavedEdits } from "../components/profiles/draftSync";
import { profileNameValidationError, profileStartUrlValidationError, selectedProxyIdForDraft } from "../components/profiles/profileWorkbenchHelpers";
import { type ProxyCheckResult, type ProxyUrlInput, proxyCheckResult, proxyUrlBlockReason } from "../components/profiles/proxyEditorState";
import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import type { WorkbenchView } from "../components/registry/registryStats";
import { api, launchErrorMessage, profileErrorMessage } from "../lib/apiClient";
import { omitKeys, withoutIds } from "../lib/collectionState";
import { launchGeoSummary } from "../lib/launchGeoDisplay";
import type { BrowserEnvironment, NetworkCheckResult } from "../shared/entities";
import { networkCheckSummaryText } from "../shared/networkCheckDisplay";
import {
  abortProfileLaunchRequest,
  abortProfileStopRequest,
  armProfileStopRequestDeadline,
  isAbortError,
  launchResponseMatchesRequest,
  type ProfileLaunchRequest,
  type ProfileStopRequest,
  PROFILE_STOP_REQUEST_TIMEOUT_MS,
  registerProfileLaunchRequest,
  registerProfileStopRequest,
  rekeyProfileLaunchRequest,
  raceAbortSignal,
  runAbortableSingleFlight,
  SESSION_STATE_POLL_TIMEOUT_MS,
  upsertSessionByGeneration,
} from "./profileLaunchState";
import {
  type BrowserProfile,
  type PanelState,
  type ProfilePreflightReport,
  type SessionSummary,
  nowIso,
} from "../shared/profile";

type DrawerMode = "edit" | "settings" | "details" | "columns" | null;

/**
 * Drafts and state arrive as refs because most of these actions resume after a request, and a batch
 * launch keeps one closure for as long as its slowest browser takes to start.
 */
export function useProfileLifecycleActions({
  browserCoreMissing,
  draftBaselineRef,
  draftIsNewRef,
  draftProxyLibraryIds,
  draftRef,
  launchRequestsRef,
  loadState,
  localProxyDraftIds,
  markLaunchPending,
  markStopPending,
  proxyUrlInputRef,
  reportSettledLaunch,
  revealProfile,
  setBusy,
  setConfirmDialog,
  setDraftProxyLibraryIds,
  setDrawerMode,
  setLocalProxyDraftIds,
  setPreflight,
  setProxyCheck,
  setSelectedId,
  setSelectedIds,
  setState,
  setWorkbenchView,
  settleSavedDraft,
  stateRef,
  stopRequestsRef,
  t,
  locale,
  toast,
}: {
  browserCoreMissing: boolean;
  /** The stored record the draft was cloned from. */
  draftBaselineRef: RefObject<BrowserProfile | null>;
  draftIsNewRef: RefObject<boolean>;
  draftProxyLibraryIds: Record<string, string>;
  draftRef: RefObject<BrowserProfile | null>;
  launchRequestsRef: MutableRefObject<Map<string, ProfileLaunchRequest>>;
  loadState: (signal?: AbortSignal) => Promise<unknown>;
  localProxyDraftIds: Set<string>;
  markLaunchPending: (id: string, pending: boolean) => void;
  markStopPending: (id: string, pending: boolean) => void;
  proxyUrlInputRef: RefObject<ProxyUrlInput>;
  reportSettledLaunch: (session: SessionSummary) => void;
  /** Selects a profile and opens its details, unless that would discard what the user is working on. */
  revealProfile: (id: string) => void;
  setBusy: Dispatch<SetStateAction<string>>;
  setConfirmDialog: Dispatch<SetStateAction<ConfirmDialogState>>;
  setDraftProxyLibraryIds: Dispatch<SetStateAction<Record<string, string>>>;
  setDrawerMode: Dispatch<SetStateAction<DrawerMode>>;
  setLocalProxyDraftIds: Dispatch<SetStateAction<Set<string>>>;
  setPreflight: Dispatch<SetStateAction<ProfilePreflightReport | null>>;
  setProxyCheck: Dispatch<SetStateAction<ProxyCheckResult>>;
  setSelectedId: Dispatch<SetStateAction<string>>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  setState: Dispatch<SetStateAction<PanelState | null>>;
  setWorkbenchView: Dispatch<SetStateAction<WorkbenchView>>;
  /** Continues the editor with the saved record, unless it has moved on to another draft. */
  settleSavedDraft: (sent: BrowserProfile, saved: BrowserProfile) => void;
  stateRef: RefObject<PanelState | null>;
  stopRequestsRef: MutableRefObject<Map<string, ProfileStopRequest>>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  locale: Locale;
  toast: (kind: "success" | "error" | "info", text: string) => void;
}) {
  function showBrowserCoreMissing() {
    setWorkbenchView("runtimeCheck");
    setDrawerMode(null);
    toast("error", t("browserCore.missingAction"));
  }

  async function persistDraft(notify: boolean): Promise<BrowserProfile | null> {
    const draft = draftRef.current;
    if (!draft) return null;
    const draftIsNew = draftIsNewRef.current;
    const state = stateRef.current;
    const proxyUrlError = proxyUrlBlockReason(draft, proxyUrlInputRef.current, t);
    if (proxyUrlError) throw new Error(proxyUrlError);
    // The trash has to be part of the judgement here too, not only in the inline field error: a
    // soft-deleted environment keeps its `profiles` row, so saving over its name reaches the store and
    // comes back as a 409 that the panel could have caught.
    const nameError = profileNameValidationError(draft, state?.profiles ?? [], draftIsNew, t, state?.trash ?? []);
    if (nameError) throw new Error(nameError);
    const startUrlError = profileStartUrlValidationError(draft, t);
    if (startUrlError) throw new Error(startUrlError);
    const payload = { ...draft, updatedAt: nowIso() };
    const draftProxyId = draftProxyIdFor(draft);
    let savedEnvironment: BrowserEnvironment;
    if (draftIsNew) {
      savedEnvironment = await api<BrowserEnvironment>("/api/environments", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (draftProxyId) {
        savedEnvironment = await api<BrowserEnvironment>(`/api/environments/${savedEnvironment.id}`, {
          method: "PUT",
          body: JSON.stringify({ ...savedEnvironment.runtimeProfile, proxyId: draftProxyId }),
        });
      }
    } else {
      savedEnvironment = await api<BrowserEnvironment>(`/api/environments/${draft.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...payload, proxyId: draftProxyId ?? null }),
      });
    }
    const saved = savedEnvironment.runtimeProfile;
    setState((current) =>
      current
        ? {
            ...current,
            profiles: draftIsNew
              ? [saved, ...current.profiles]
              : current.profiles.map((profile) => (profile.id === saved.id ? saved : profile)),
            environments: current.environments
              ? draftIsNew
                ? [savedEnvironment, ...current.environments]
                : current.environments.map((environment) => (environment.id === savedEnvironment.id ? savedEnvironment : environment))
              : current.environments,
            meta: draftIsNew ? { ...current.meta, profileCount: current.meta.profileCount + 1 } : current.meta,
          }
        : current,
    );
    // Only what was sent is settled: a proxy source picked while the request ran is still unsaved.
    setLocalProxyDraftIds((current) =>
      current.has(draft.id) === localProxyDraftIds.has(draft.id) ? withoutIds(current, [draft.id, saved.id]) : current,
    );
    setDraftProxyLibraryIds((current) =>
      current[draft.id] === draftProxyLibraryIds[draft.id] ? omitKeys(current, [draft.id, saved.id]) : current,
    );
    settleSavedDraft(draft, saved);
    // Saving creates the group and tags it names, and only a state read brings those records in.
    if (namesUnknownRegistryRecord(savedEnvironment, state)) void loadState().catch(() => undefined);
    if (notify) toast("success", t(draftIsNew ? "toast.created" : "toast.saved"));
    return saved;
  }

  function draftProxyIdFor(draft: BrowserProfile): string | undefined {
    return localProxyDraftIds.has(draft.id)
      ? undefined
      : selectedProxyIdForDraft(draft, stateRef.current?.environments ?? [], draftProxyLibraryIds);
  }

  /** Saves the open draft for an action that runs on the stored record, when it differs from that record. */
  async function persistDraftIfEdited(): Promise<BrowserProfile | null> {
    const draft = draftRef.current;
    if (!draft) return null;
    const baseline = draftBaselineRef.current;
    const storedProxyId = stateRef.current?.environments?.find((environment) => environment.id === draft.id)?.proxyId || undefined;
    const unedited = !draftIsNewRef.current
      && baseline?.id === draft.id
      && !hasUnsavedEdits(draft, baseline)
      && draftProxyIdFor(draft) === storedProxyId
      && !proxyUrlBlockReason(draft, proxyUrlInputRef.current, t);
    return unedited ? draft : persistDraft(false);
  }

  async function saveDraft(): Promise<BrowserProfile | null> {
    setBusy("save");
    try {
      return await persistDraft(true);
    } catch (error) {
      toast("error", profileErrorMessage(error, t));
      throw error;
    } finally {
      setBusy("");
    }
  }

  async function duplicateProfile() {
    const draft = draftRef.current;
    if (!draft) return;
    setBusy("duplicate");
    try {
      const profile = await api<BrowserProfile>(`/api/profiles/${draft.id}/duplicate`, { method: "POST" });
      setState((current) =>
        current
          ? {
              ...current,
              profiles: [profile, ...current.profiles],
              meta: { ...current.meta, profileCount: current.meta.profileCount + 1 },
            }
          : current,
      );
      // The new record's environment, proxy binding and registry counts only come with a state read.
      await loadState().catch(() => undefined);
      const current = draftRef.current;
      if (current?.id === draft.id && !hasUnsavedEdits(current, draft)) {
        setSelectedId(profile.id);
        setDrawerMode("edit");
      }
      toast("success", t("toast.duplicated"));
    } catch (error) {
      toast("error", (error as Error).message);
      window.setTimeout(() => void loadState(), 300);
    } finally {
      setBusy("");
    }
  }

  async function deleteProfile(closeDraftDrawer: () => void) {
    const draft = draftRef.current;
    if (!draft) return;
    if (draftIsNewRef.current) {
      closeDraftDrawer();
      return;
    }
    setConfirmDialog({
      title: t("confirm.deleteProfileTitle"),
      body: t("confirm.deleteProfile", { name: draft.name }),
      confirmLabel: t("actions.delete"),
      tone: "danger",
      busyKey: "delete",
      onConfirm: () => deleteProfileNow(draft.id),
    });
  }

  async function deleteProfileNow(id: string) {
    setBusy("delete");
    try {
      await api(`/api/profiles/${id}`, { method: "DELETE" });
      setSelectedIds((current) => withoutIds(current, [id]));
      setConfirmDialog(null);
      setDrawerMode(null);
      await loadState();
      toast("success", t("toast.deleted"));
    } catch (error) {
      toast("error", (error as Error).message);
    } finally {
      setBusy("");
    }
  }

  /** Launches the stored record. The editor may hold edits the user walked away from; they stay unsaved. */
  async function launchProfile(id?: string) {
    if (id) await launch(id, false);
  }

  /** Launch pressed inside the editor: what the form shows is what has to start, so it is saved first. */
  async function launchDraft() {
    const draft = draftRef.current;
    if (draft) await launch(draft.id, true);
  }

  async function launch(id: string, saveDraftFirst: boolean) {
    if (launchRequestsRef.current.has(id)) return;
    if (browserCoreMissing) {
      showBrowserCoreMissing();
      return;
    }
    const profile = saveDraftFirst
      ? draftRef.current
      : stateRef.current?.profiles.find((item) => item.id === id);
    if (!profile) return;

    const request = registerProfileLaunchRequest(
      launchRequestsRef.current,
      id,
      stateRef.current?.sessions.find((session) => session.profileId === id),
    );
    markLaunchPending(id, true);
    let requestProfileId = id;
    let attemptedLaunchId: string | null = null;
    try {
      let launchTarget = profile;
      if (saveDraftFirst) {
        const saved = await persistDraftIfEdited();
        if (!saved) {
          finishLaunchRequest(requestProfileId, request);
          return;
        }
        launchTarget = saved;
      }
      if (launchTarget.id !== requestProfileId) {
        if (!rekeyProfileLaunchRequest(launchRequestsRef.current, requestProfileId, launchTarget.id, request)) {
          finishLaunchRequest(requestProfileId, request);
          return;
        }
        markLaunchPending(requestProfileId, false);
        requestProfileId = launchTarget.id;
        markLaunchPending(requestProfileId, true);
      }
      attemptedLaunchId = launchTarget.id;
      const session = await api<SessionSummary>(`/api/environments/${launchTarget.id}/launch`, {
        body: JSON.stringify({ launchRequestId: request.requestId }),
        method: "POST",
        signal: request.controller.signal,
      });
      if (request.controller.signal.aborted) return;
      if (launchRequestsRef.current.get(requestProfileId) !== request) return;
      if (!launchResponseMatchesRequest(request, session)) return;
      upsertSession(session);
      if (session.startedAt) request.observedStartedAt = session.startedAt;
      if (session.status === "launching") return;
      finishLaunchRequest(requestProfileId, request);
      reportSettledLaunch(session);
    } catch (error) {
      if (request.controller.signal.aborted || isAbortError(error)) return;
      finishLaunchRequest(requestProfileId, request);
      toast("error", launchErrorMessage(error, t));
      if (attemptedLaunchId) revealProfile(attemptedLaunchId);
      void loadState().catch(() => undefined);
    }
  }

  function finishLaunchRequest(id: string, request: ProfileLaunchRequest) {
    if (!abortProfileLaunchRequest(launchRequestsRef.current, id, request)) return;
    markLaunchPending(id, false);
  }

  async function stopProfile(id = draftRef.current?.id) {
    if (!id) return;
    const request = registerProfileStopRequest(stopRequestsRef.current, id);
    if (!request) return;
    const pendingLaunch = launchRequestsRef.current.get(id);
    if (pendingLaunch) {
      // Keep the request identity and launch-pending affordance until the server acknowledges Stop. A
      // transport failure is not cancellation; retaining it keeps Stop reachable for an exact-token retry.
      pendingLaunch.cancellationPending = true;
      pendingLaunch.controller.abort();
    }
    markStopPending(id, true);
    const clearStopDeadline = armProfileStopRequestDeadline(request, PROFILE_STOP_REQUEST_TIMEOUT_MS);
    let reconcileAfterFailure = false;
    try {
      const session = await raceAbortSignal(
        request.controller.signal,
        api<SessionSummary>(`/api/environments/${id}/stop`, {
          body: pendingLaunch
            ? JSON.stringify({ launchRequestId: pendingLaunch.requestId })
            : undefined,
          method: "POST",
          signal: request.controller.signal,
        }),
      );
      if (stopRequestsRef.current.get(id) !== request) return;
      if (pendingLaunch && abortProfileLaunchRequest(launchRequestsRef.current, id, pendingLaunch)) {
        markLaunchPending(id, false);
      }
      upsertSession(session);
      // The server refuses to claim a process exit nobody observed, so the panel must not claim it
      // either: a green "session stopped" here was the last thing the user saw before the browser core
      // and extension operations started refusing with no visible reason.
      if (session.closeUnconfirmed) {
        toast("error", session.lastError ?? t("toast.stopUnconfirmed"));
      } else {
        toast("success", t("toast.stopped"));
      }
    } catch (error) {
      if (stopRequestsRef.current.get(id) !== request) return;
      reconcileAfterFailure = true;
      if (request.timedOut) {
        toast("error", t("toast.stopRequestTimeout"));
      } else {
        toast("error", (error as Error).message);
      }
    } finally {
      clearStopDeadline();
    }
    if (reconcileAfterFailure) {
      await runAbortableSingleFlight(
        { controller: null, current: null },
        SESSION_STATE_POLL_TIMEOUT_MS,
        (signal) => loadState(signal),
        () => undefined,
      );
    }
    if (abortProfileStopRequest(stopRequestsRef.current, id, request)) {
      markStopPending(id, false);
    }
  }

  async function checkPreflight() {
    if (!draftRef.current) return;
    if (browserCoreMissing) {
      showBrowserCoreMissing();
      return;
    }
    setBusy("preflight");
    try {
      const saved = await persistDraftIfEdited();
      if (!saved) return;
      const report = await api<ProfilePreflightReport>(`/api/environments/${saved.id}/preflight`, { method: "POST" });
      // An edit or another selection made meanwhile outdates the report, like it resets a shown one.
      const current = draftRef.current;
      const baseline = draftBaselineRef.current;
      if (current?.id === saved.id && !hasUnsavedEdits(current, baseline?.id === saved.id ? baseline : saved)) {
        setPreflight(report);
        if (!report.ok || report.summary.warn > 0) revealProfile(saved.id);
      }
      toastPreflight(report);
    } catch (error) {
      // Preflight saves the draft first, so this catch also sees the store's name 409.
      toast("error", profileErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  /**
   * Refreshes a report that is already on screen, after an install changed what it says. It describes the
   * stored record: the install took long enough for the editor to hold something else by now.
   */
  async function rerunPreflight(profileId: string) {
    setBusy("preflight");
    try {
      const report = await api<ProfilePreflightReport>(`/api/environments/${profileId}/preflight`, { method: "POST" });
      setPreflight((current) => (current?.profileId === profileId ? report : current));
      toastPreflight(report);
    } catch (error) {
      toast("error", profileErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  function toastPreflight(report: ProfilePreflightReport) {
    if (report.ok && report.summary.warn > 0) {
      toast("info", t("toast.preflightPassWithWarnings", { count: report.summary.warn }));
    } else {
      toast(report.ok ? "success" : "error", preflightToastMessage(report, t, locale));
    }
  }

  function upsertSession(session: SessionSummary) {
    setState((current) => {
      if (!current) return current;
      return {
        ...current,
        sessions: upsertSessionByGeneration(current.sessions, session),
      };
    });
  }

  async function checkProxy() {
    const draft = draftRef.current;
    if (!draft) return;
    const draftIsNew = draftIsNewRef.current;
    let checked = draft;
    setBusy("proxy");
    setProxyCheck(null);
    try {
      const saved = draftIsNew ? null : await persistDraftIfEdited();
      checked = saved ?? draft;
      const result = saved
        ? await api<NetworkCheckResult>(`/api/environments/${saved.id}/network-check`, { method: "POST" })
        : await api<NetworkCheckResult>("/api/proxy/check", {
            method: "POST",
            body: JSON.stringify({ proxy: draft.proxy }),
          });
      const summary = networkCheckSummaryText(result, {
        emptyText: t("table.ipUnchecked"),
        failedText: t("table.ipCheckFailed"),
        includeFlag: true,
        locale,
      });
      setProxyCheck(proxyCheckResult(checked, summary));
      if (saved) await loadState();
      toast(result.ok ? "success" : "error", result.ok ? t("toast.proxyReady") : summary);
    } catch (error) {
      // An existing environment is saved before it is checked, so a name 409 can land here too and the
      // result line would otherwise print the store's Chinese literal to an en-US panel.
      const message = profileErrorMessage(error, t);
      setProxyCheck(proxyCheckResult(checked, message));
      if (!draftIsNew) await loadState();
      toast("error", message);
    } finally {
      setBusy("");
    }
  }

  // Deliberately does not persist the draft first, unlike checkProxy: nothing is stored, so there is no
  // saved environment to attach the answer to. That also keeps the draft's proxy the thing being asked
  // about — saving first would answer for whatever the save normalized it into.
  async function resolveProxyGeoip() {
    const draft = draftRef.current;
    if (!draft) return;
    setBusy("proxy-geoip");
    setProxyCheck(null);
    try {
      const result = await api<NetworkCheckResult>("/api/proxy/geoip", {
        method: "POST",
        body: JSON.stringify({ proxy: draft.proxy }),
      });
      const summary = launchGeoSummary(result, t);
      setProxyCheck(proxyCheckResult(draft, summary));
      toast("success", summary);
    } catch (error) {
      const message = profileErrorMessage(error, t);
      setProxyCheck(proxyCheckResult(draft, message));
      toast("error", message);
    } finally {
      setBusy("");
    }
  }

  return {
    checkPreflight,
    checkProxy,
    deleteProfile,
    duplicateProfile,
    launchDraft,
    launchProfile,
    persistDraft,
    rerunPreflight,
    resolveProxyGeoip,
    saveDraft,
    showBrowserCoreMissing,
    stopProfile,
  };
}

/** Counts and names on the Groups and Tags pages come from these lists, which a save does not return. */
function namesUnknownRegistryRecord(environment: BrowserEnvironment, state: PanelState | null): boolean {
  if (!state) return false;
  const missing = (records: Array<{ id: string }> | undefined, id: string) =>
    Boolean(records && !records.some((record) => record.id === id));
  return Boolean(environment.groupId && missing(state.groups, environment.groupId))
    || environment.tagIds.some((id) => missing(state.tags, id));
}
