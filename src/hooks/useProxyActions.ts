import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import type { TranslationKey } from "../i18n";
import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import { api, apiNdjson, errorMessage, profileErrorMessage, referenceErrorMessage } from "../lib/apiClient";
import type {
  ProxyBatchDeleteResult,
  ProxyEntity,
  ProxyImportResult,
  ProxySubscriptionEntity,
  ProxySubscriptionRefreshResult,
} from "../shared/entities";
import type { PanelState } from "../shared/profile";

type ProxyBatchLine =
  | { started: number }
  | { id: string; result: { ok: boolean } }
  | { done: true; error?: string };

export type ProxyBatchProgress = {
  total: number;
  started: number;
  ok: number;
  failed: number;
  startedAt: number;
  cancel: () => void;
};

/**
 * Drives one streamed batch check and returns the final summary. Extracted from the hook so its
 * cancellation, partial-stream and interrupt contracts can be tested without React state.
 */
export async function runProxyBatchCheck(options: {
  ids: string[];
  signal: AbortSignal;
  onProgress: (progress: ProxyBatchProgress) => void;
  refresh: (signal?: AbortSignal) => Promise<unknown>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  cancel?: () => void;
  now?: () => number;
}): Promise<{ outcome: "completed"; ok: number; failed: number } | { outcome: "cancelled"; completed: number; total: number } | { outcome: "error"; error: unknown }> {
  const { ids, signal, onProgress, refresh, t } = options;
  const now = options.now ?? Date.now;
  const progress: ProxyBatchProgress = {
    total: ids.length,
    started: 0,
    ok: 0,
    failed: 0,
    startedAt: now(),
    cancel: options.cancel ?? (() => undefined),
  };
  onProgress({ ...progress });
  // Coalesced, not one refresh per line: a hundred results would otherwise fire a hundred full state
  // reads, and each read is far more expensive than the row it would repaint. One refresh in flight at
  // a time, with at most one more queued, keeps rows landing continuously without the storm.
  let refreshing = false;
  let refreshQueued = false;
  const refreshSoon = async () => {
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshQueued = false;
        await refresh(signal);
      } while (refreshQueued && !signal.aborted);
    } catch {
      // A failed reconciliation refresh must not hide the batch result; the final refresh reports it.
    } finally {
      refreshing = false;
    }
  };
  try {
    let done = false;
    await apiNdjson<ProxyBatchLine>("/api/proxies/batch/check", { ids, progress: true }, (line) => {
      if ("done" in line) {
        if (line.error) throw new Error(line.error);
        done = true;
        return;
      }
      if ("started" in line) {
        progress.started = line.started;
      } else {
        if (line.result.ok) progress.ok++;
        else progress.failed++;
        void refreshSoon();
      }
      onProgress({ ...progress });
    }, signal);
    const { ok, failed } = progress;
    if (!done || ok + failed !== progress.total) throw new Error(t("proxy.batch.interrupted"));
    return { outcome: "completed", ok, failed };
  } catch (error) {
    if (signal.aborted) {
      return { outcome: "cancelled", completed: progress.ok + progress.failed, total: progress.total };
    }
    return { outcome: "error", error };
  }
}

type ProxyEditorState =
  | { mode: "create" }
  | { mode: "edit"; proxy: ProxyEntity }
  | null;

type ProxyReferenceState = {
  action: "replace" | "unbind" | "delete";
  proxy: ProxyEntity;
} | null;

export type ProxySubscriptionEditorState =
  | { mode: "create" }
  | { mode: "edit"; subscription: ProxySubscriptionEntity }
  | null;

/** A finished import: a result to show, or the error the dialog should render in place. */
export type ProxyImportOutcome = { result?: ProxyImportResult; error?: unknown };

type SubscriptionRefreshOutcome = { subscription: ProxySubscriptionEntity; result: ProxySubscriptionRefreshResult };

export function useProxyActions({
  loadState,
  setBusy,
  setConfirmDialog,
  setProxyEditor,
  setProxyReference,
  setProxySubscriptionEditor,
  state,
  t,
  toast,
}: {
  loadState: (signal?: AbortSignal) => Promise<unknown>;
  setBusy: Dispatch<SetStateAction<string>>;
  setConfirmDialog: Dispatch<SetStateAction<ConfirmDialogState>>;
  setProxyEditor: Dispatch<SetStateAction<ProxyEditorState>>;
  setProxyReference: Dispatch<SetStateAction<ProxyReferenceState>>;
  setProxySubscriptionEditor?: Dispatch<SetStateAction<ProxySubscriptionEditorState>>;
  state: PanelState | null;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  toast: (kind: "success" | "error" | "info", text: string) => void;
}) {
  const batchController = useRef<AbortController | null>(null);
  const [proxyBatch, setProxyBatch] = useState<ProxyBatchProgress | null>(null);
  useEffect(() => () => batchController.current?.abort(), []);

  /** Runs `apply` at once, or after a confirmation when it turns environments of the proxy direct or blocks chains. */
  async function confirmSideEffects(proxy: ProxyEntity, patch: Partial<ProxyEntity>, apply: () => Promise<unknown>) {
    const count = proxyReferenceCount(proxy.id);
    const disables = patch.status === "disabled" && proxy.status !== "disabled" && count > 0;
    // A front proxy may not have one itself, so everything already chained through this proxy would stop connecting.
    const blockedChains = patch.preProxyId && !proxy.preProxyId ? chainText("proxy.edit.blockedChains", [proxy.id]) : "";
    if (!disables && !blockedChains) {
      await apply();
      return;
    }
    setConfirmDialog({
      title: t(disables ? "proxy.disable.title" : "proxy.edit.blockedChainsTitle", { name: proxy.name }),
      body: [disables ? t("proxy.disable.body", { count }) : "", blockedChains].filter(Boolean).join(" "),
      confirmLabel: t(disables ? "actions.disable" : "actions.save"),
      tone: "danger",
      busyKey: `proxy-update:${proxy.id}`,
      onConfirm: async () => {
        await apply();
        setConfirmDialog(null);
      },
    });
  }

  function updateProxy(proxy: ProxyEntity, patch: Partial<ProxyEntity>): Promise<void> {
    return confirmSideEffects(proxy, patch, () => updateProxyNow(proxy, patch));
  }

  async function updateProxyNow(proxy: ProxyEntity, patch: Partial<ProxyEntity>) {
    setBusy(`proxy-update:${proxy.id}`);
    try {
      await api<ProxyEntity>(`/api/proxies/${proxy.id}`, {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      await loadState();
      toast("success", t("toast.proxyUpdated"));
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function openProxyEditor(mode: "create", proxy?: ProxyEntity): Promise<void>;
  async function openProxyEditor(mode: "edit", proxy: ProxyEntity): Promise<void>;
  async function openProxyEditor(mode: "create" | "edit", proxy?: ProxyEntity): Promise<void> {
    if (mode === "create") {
      setProxyEditor({ mode });
      return;
    }
    if (!proxy) return;
    setBusy(`proxy-load:${proxy.id}`);
    try {
      const fullProxy = await api<ProxyEntity>(`/api/proxies/${proxy.id}?secrets=1`);
      setProxyEditor({ mode, proxy: fullProxy });
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function saveProxyDraft(mode: "create" | "edit", input: Partial<ProxyEntity>, proxy?: ProxyEntity): Promise<boolean> {
    if (mode !== "edit" || !proxy) return saveProxyDraftNow(mode, input, proxy);
    let saved = false;
    await confirmSideEffects(proxy, input, async () => {
      saved = await saveProxyDraftNow(mode, input, proxy);
    });
    return saved;
  }

  async function saveProxyDraftNow(mode: "create" | "edit", input: Partial<ProxyEntity>, proxy?: ProxyEntity): Promise<boolean> {
    const busyKey = mode === "create" ? "proxy-create" : proxy ? `proxy-update:${proxy.id}` : "proxy-update";
    setBusy(busyKey);
    try {
      if (mode === "create") {
        await api<ProxyEntity>("/api/proxies", {
          method: "POST",
          body: JSON.stringify(createProxyPayload(input)),
        });
        toast("success", t("toast.proxyCreated"));
      } else if (proxy) {
        await api<ProxyEntity>(`/api/proxies/${proxy.id}`, {
          method: "PUT",
          body: JSON.stringify(input),
        });
        toast("success", t("toast.proxyUpdated"));
      }
      setProxyEditor(null);
      await loadState();
      return true;
    } catch (error) {
      toast("error", errorMessage(error));
      return false;
    } finally {
      setBusy("");
    }
  }

  function proxyReferenceCount(proxyId: string): number {
    return (state?.environments ?? []).filter((environment) => !environment.deletedAt && environment.proxyId === proxyId).length;
  }

  /** Names what uses one of these proxies as its front proxy; "" for nothing. */
  function chainText(key: "proxy.delete.brokenChains" | "proxy.edit.blockedChains", frontProxyIds: string[]): string {
    const front = new Set(frontProxyIds);
    const proxies = (state?.proxies ?? []).filter((proxy) => !front.has(proxy.id) && front.has(proxy.preProxyId)).length;
    const environments = (state?.environments ?? []).filter(({ deletedAt, runtimeProfile }) =>
      !deletedAt && runtimeProfile.proxy.enabled && front.has(runtimeProfile.proxy.preProxyId)).length;
    return proxies + environments > 0 ? t(key, { proxies, environments }) : "";
  }

  /** What stops working when these proxies are gone, because its chain starts with one of them; "" for nothing. */
  function brokenChainText(deletedIds: string[]): string {
    return chainText("proxy.delete.brokenChains", deletedIds);
  }

  function requestProxyDelete(proxy: ProxyEntity) {
    if (proxyReferenceCount(proxy.id) > 0) {
      setProxyReference({ action: "delete", proxy });
      return;
    }
    setConfirmDialog({
      title: t("proxy.delete.title", { name: proxy.name }),
      body: [t("proxy.delete.body"), brokenChainText([proxy.id])].filter(Boolean).join(" "),
      confirmLabel: t("actions.delete"),
      tone: "danger",
      busyKey: `proxy-delete:${proxy.id}`,
      onConfirm: () => deleteProxyNow(proxy),
    });
  }

  async function duplicateProxy(proxy: ProxyEntity) {
    setBusy(`proxy-duplicate:${proxy.id}`);
    try {
      await api<ProxyEntity>(`/api/proxies/${proxy.id}/duplicate`, { method: "POST" });
      await loadState();
      toast("success", t("toast.proxyDuplicated"));
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function replaceProxyReferences(proxy: ProxyEntity, targetId: string) {
    const target = state?.proxies?.find((item) => item.id === targetId);
    if (!target) {
      toast("error", t("error.invalidTarget"));
      return;
    }
    setBusy(`proxy-replace:${proxy.id}`);
    try {
      await api(`/api/proxies/${proxy.id}/replace-references`, {
        method: "POST",
        body: JSON.stringify({ targetId }),
      });
      setProxyReference(null);
      await loadState();
      toast("success", t("toast.proxyReferencesReplaced"));
    } catch (error) {
      toast("error", profileErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  async function unbindProxyReferences(proxy: ProxyEntity) {
    setBusy(`proxy-unbind:${proxy.id}`);
    try {
      // The dialog says these environments go direct; "unbind and delete" says they stop launching.
      await api(`/api/proxies/${proxy.id}/replace-references`, {
        method: "POST",
        body: JSON.stringify({ direct: true }),
      });
      setProxyReference(null);
      await loadState();
      toast("success", t("toast.proxyReferencesUnbound"));
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function replaceProxyReferencesAndDelete(proxy: ProxyEntity, targetId: string) {
    const target = state?.proxies?.find((item) => item.id === targetId);
    if (!target) {
      toast("error", t("error.invalidTarget"));
      return;
    }
    setBusy(`proxy-delete:${proxy.id}`);
    try {
      await api(`/api/proxies/${proxy.id}/replace-references`, {
        method: "POST",
        body: JSON.stringify({ targetId }),
      });
      await api(`/api/proxies/${proxy.id}`, { method: "DELETE" });
      setProxyReference(null);
      await loadState();
      toast("success", t("toast.proxyDeleted"));
    } catch (error) {
      toast("error", referenceErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  async function unbindProxyReferencesAndDelete(proxy: ProxyEntity) {
    setBusy(`proxy-delete:${proxy.id}`);
    try {
      await api(`/api/proxies/${proxy.id}/replace-references`, { method: "POST" });
      await api(`/api/proxies/${proxy.id}`, { method: "DELETE" });
      setProxyReference(null);
      await loadState();
      toast("success", t("toast.proxyDeleted"));
    } catch (error) {
      toast("error", referenceErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  async function checkManagedProxy(proxy: ProxyEntity) {
    setBusy(`proxy-check:${proxy.id}`);
    try {
      await api(`/api/proxies/${proxy.id}/check`, { method: "POST" });
      await loadState();
      toast("success", t("toast.proxyReady"));
    } catch (error) {
      await loadState();
      toast("error", profileErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  async function batchCheckProxies(ids: string[]) {
    if (ids.length === 0 || batchController.current) return;
    const controller = new AbortController();
    batchController.current = controller;
    const progress: ProxyBatchProgress = {
      total: ids.length,
      started: 0,
      ok: 0,
      failed: 0,
      startedAt: Date.now(),
      cancel: () => controller.abort(),
    };
    setProxyBatch({ ...progress });
    setBusy("proxy-batch");
    try {
      const result = await runProxyBatchCheck({
        ids,
        signal: controller.signal,
        cancel: () => controller.abort(),
        onProgress: (next) => {
          Object.assign(progress, next);
          setProxyBatch({ ...next });
        },
        refresh: (signal) => loadState(signal),
        t,
      });
      if (result.outcome === "completed") {
        toast(result.failed === 0 ? "success" : "info", t("toast.proxyBatchChecked", { ok: result.ok, failed: result.failed }));
      } else if (result.outcome === "cancelled") {
        toast("info", t("proxy.batch.cancelled", { completed: result.completed, total: result.total }));
      } else {
        toast("error", errorMessage(result.error));
      }
    } finally {
      // An older streamed snapshot must not land after the final refresh.
      controller.abort();
      batchController.current = null;
      setProxyBatch(null);
      setBusy((current) => current === "proxy-batch" ? "" : current);
      await loadState().catch((error) => toast("error", errorMessage(error)));
    }
  }

  function requestBatchProxyDelete(ids: string[]) {
    if (ids.length === 0) return;
    // The server keeps the proxies an environment is bound to, in the trash too, so their chains stay.
    const environments = [...(state?.environments ?? []), ...(state?.trash ?? []).map((item) => item.environment)];
    const bound = new Set(environments.map((environment) => environment.proxyId));
    setConfirmDialog({
      title: t("proxy.batch.deleteTitle", { count: ids.length }),
      body: [t("proxy.batch.deleteBody"), brokenChainText(ids.filter((id) => !bound.has(id)))].filter(Boolean).join(" "),
      confirmLabel: t("actions.delete"),
      tone: "danger",
      busyKey: "proxy-batch",
      onConfirm: () => batchDeleteProxiesNow(ids),
    });
  }

  async function batchDeleteProxiesNow(ids: string[]) {
    setBusy("proxy-batch");
    try {
      const result = await api<ProxyBatchDeleteResult>("/api/proxies/batch/delete", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setConfirmDialog(null);
      await loadState();
      toast(
        result.blocked.length === 0 ? "success" : "info",
        t("toast.proxyBatchDeleted", { deleted: result.deleted.length, blocked: result.blocked.length }),
      );
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  // Pasted share links, a base64 node list, a Clash/mihomo YAML, or a subscription body. The server
  // decides what each line becomes — a native socks/http proxy or an xray node — and reports every
  // line it could not use, masked. Failures return to the dialog instead of a toast: the dialog is
  // where the user pasted the source and can fix it.
  async function importProxyLinks(text: string): Promise<ProxyImportOutcome> {
    return importProxies("/api/proxies/import-links", { text });
  }

  async function importProxies(route: string, body: Record<string, unknown>): Promise<ProxyImportOutcome> {
    setBusy("proxy-import");
    try {
      const result = await api<ProxyImportResult>(route, { method: "POST", body: JSON.stringify(body) });
      await loadState();
      const imported = result.imported.length + (result.adopted ?? 0);
      toast(imported > 0 ? "success" : "info", t("toast.proxiesImported", { count: imported }));
      return { result };
    } catch (error) {
      return { error };
    } finally {
      setBusy("");
    }
  }

  // Remembered subscriptions. Every mutation reloads the state: a refresh can add, rename, remove or
  // detach proxies, and the list must show what the library holds now.
  async function openProxySubscriptionEditor(mode: "create"): Promise<void>;
  async function openProxySubscriptionEditor(mode: "edit", subscription: ProxySubscriptionEntity): Promise<void>;
  async function openProxySubscriptionEditor(mode: "create" | "edit", subscription?: ProxySubscriptionEntity): Promise<void> {
    if (!setProxySubscriptionEditor) return;
    if (mode === "create") {
      setProxySubscriptionEditor({ mode });
      return;
    }
    if (!subscription) return;
    setBusy(`subscription-load:${subscription.id}`);
    try {
      const full = await api<ProxySubscriptionEntity>(`/api/proxy-subscriptions/${subscription.id}?secrets=1`);
      setProxySubscriptionEditor({ mode, subscription: full });
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  function reportSubscriptionResult({ subscription, result }: SubscriptionRefreshOutcome, created = false) {
    const { added, removed, kept, detached, filtered = 0 } = result;
    const key = created ? "toast.subscriptionCreated"
      : detached > 0 ? "toast.subscriptionRefreshedDetached" : "toast.subscriptionRefreshed";
    const summary = t(key, { name: subscription.name, added, removed, kept, detached });
    toast("success", filtered > 0 ? `${summary} · ${t("subscription.filtered", { count: filtered })}` : summary);
  }

  async function saveProxySubscription(mode: "create" | "edit", input: Partial<ProxySubscriptionEntity>, subscription?: ProxySubscriptionEntity) {
    const busyKey = mode === "create" ? "subscription-create" : subscription ? `subscription-update:${subscription.id}` : "subscription-update";
    setBusy(busyKey);
    try {
      if (mode === "create") {
        const outcome = await api<SubscriptionRefreshOutcome>("/api/proxy-subscriptions", { method: "POST", body: JSON.stringify(input) });
        reportSubscriptionResult(outcome, true);
      } else if (subscription) {
        const saved = await api<ProxySubscriptionEntity>(`/api/proxy-subscriptions/${subscription.id}`, { method: "PUT", body: JSON.stringify(input) });
        toast("success", t(saved.excludeKeywords !== subscription.excludeKeywords ? "subscription.exclusionsSaved" : "toast.subscriptionSaved"));
      }
      setProxySubscriptionEditor?.(null);
      await loadState();
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function updateProxySubscription(subscription: ProxySubscriptionEntity, patch: Partial<ProxySubscriptionEntity>) {
    setBusy(`subscription-update:${subscription.id}`);
    try {
      await api<ProxySubscriptionEntity>(`/api/proxy-subscriptions/${subscription.id}`, { method: "PUT", body: JSON.stringify(patch) });
      await loadState();
      toast("success", t("toast.subscriptionSaved"));
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function refreshProxySubscription(subscription: ProxySubscriptionEntity) {
    setBusy(`subscription-refresh:${subscription.id}`);
    try {
      const outcome = await api<SubscriptionRefreshOutcome>(`/api/proxy-subscriptions/${subscription.id}/refresh`, { method: "POST" });
      await loadState();
      reportSubscriptionResult(outcome);
    } catch (error) {
      await loadState();
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function refreshAllProxySubscriptions() {
    setBusy("subscription-refresh-all");
    try {
      const response = await api<{ results: Array<{ id: string; name: string; result: ProxySubscriptionRefreshResult }> }>("/api/proxy-subscriptions/refresh-all", { method: "POST" });
      await loadState();
      const ok = response.results.filter((entry) => entry.result.ok).length;
      const failed = response.results.length - ok;
      toast(failed === 0 ? "success" : "info", t("toast.subscriptionsRefreshed", { ok, failed }));
    } catch (error) {
      await loadState();
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  function requestProxySubscriptionDelete(subscription: ProxySubscriptionEntity, proxies: "keep" | "delete") {
    const members = (state?.proxies ?? []).filter((proxy) => proxy.subscriptionId === subscription.id).length;
    setConfirmDialog({
      title: t("subscription.delete.title", { name: subscription.name }),
      body: proxies === "keep" ? t("subscription.delete.keepBody", { count: members }) : t("subscription.delete.allBody"),
      confirmLabel: t("actions.delete"),
      tone: "danger",
      busyKey: `subscription-delete:${subscription.id}`,
      onConfirm: () => deleteProxySubscriptionNow(subscription, proxies),
    });
  }

  async function deleteProxySubscriptionNow(subscription: ProxySubscriptionEntity, proxies: "keep" | "delete") {
    setBusy(`subscription-delete:${subscription.id}`);
    try {
      const outcome = await api<{ detached: string[]; deleted: string[] }>(`/api/proxy-subscriptions/${subscription.id}?proxies=${proxies}`, { method: "DELETE" });
      setConfirmDialog(null);
      await loadState();
      toast("success", t("toast.subscriptionDeleted", { detached: outcome.detached.length, deleted: outcome.deleted.length }));
    } catch (error) {
      toast("error", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function deleteProxyNow(proxy: ProxyEntity) {
    setBusy(`proxy-delete:${proxy.id}`);
    try {
      await api(`/api/proxies/${proxy.id}`, { method: "DELETE" });
      setConfirmDialog(null);
      setProxyReference(null);
      await loadState();
      toast("success", t("toast.proxyDeleted"));
    } catch (error) {
      toast("error", referenceErrorMessage(error, t));
    } finally {
      setBusy("");
    }
  }

  return {
    batchCheckProxies,
    brokenChainText,
    proxyBatch,
    checkManagedProxy,
    deleteProxyNow,
    duplicateProxy,
    importProxyLinks,
    openProxyEditor,
    openProxySubscriptionEditor,
    refreshAllProxySubscriptions,
    refreshProxySubscription,
    requestBatchProxyDelete,
    requestProxySubscriptionDelete,
    proxyReferenceCount,
    replaceProxyReferences,
    replaceProxyReferencesAndDelete,
    requestProxyDelete,
    saveProxyDraft,
    saveProxySubscription,
    unbindProxyReferences,
    unbindProxyReferencesAndDelete,
    updateProxy,
    updateProxySubscription,
  };
}

function createProxyPayload(input: Partial<ProxyEntity>): Partial<ProxyEntity> {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...payload } = input;
  return payload;
}
