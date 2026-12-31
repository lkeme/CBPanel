import { useMemo, useSyncExternalStore } from "react";

import {
  createExtensionAcquisitionClient,
  extensionAcquisitionClient,
  type ExtensionAcquisitionClient,
  type ExtensionAcquisitionConfirmationResult,
} from "../lib/extensionAcquisitionClient";
import type { ExtensionEntity } from "../shared/entities";
import {
  EXTENSION_ACQUISITION_DISCLOSURE_VERSION,
  classifyExtensionReference,
  isCanonicalChromeExtensionId,
  type ExtensionAcquisitionSessionConfirmRequest,
  type ExtensionAcquisitionSessionCreateRequest,
  type ExtensionAcquisitionSessionView,
  type ExtensionArtifactProviderId,
  type ExtensionCatalogItem,
} from "../shared/extensionAcquisition";
import type { AppSettings, ExtensionAcquisitionSettings } from "../shared/settings";
import {
  artifactProviderEnabled,
  createInitialExtensionAcquisitionState,
  extensionAcquisitionReducer,
  preferredArtifactProvider,
  sessionViewNeedsPolling,
  type ExtensionAcquisitionFailure,
  type ExtensionAcquisitionState,
} from "./extensionAcquisitionState";

const DEFAULT_SESSION_POLL_INTERVAL_MS = 500;

export type PersistExtensionAcquisitionSettings = (
  patch: Partial<ExtensionAcquisitionSettings>,
  signal?: AbortSignal,
) => Promise<AppSettings | ExtensionAcquisitionSettings | void>;

export interface ExtensionAcquisitionControllerOptions {
  settings: ExtensionAcquisitionSettings;
  client?: ExtensionAcquisitionClient;
  persistSettings?: PersistExtensionAcquisitionSettings;
  reloadState: () => Promise<unknown>;
  pollIntervalMs?: number;
  pollDelay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  now?: () => string;
}

export interface ExtensionAcquisitionController {
  getState(): ExtensionAcquisitionState;
  subscribe(listener: () => void): () => void;
  activate(): void;
  dispose(): void;
  updateOptions(options: ExtensionAcquisitionControllerOptions): void;
  syncSettings(settings: ExtensionAcquisitionSettings): void;
  setInput(input: string): void;
  refreshCapabilities(): Promise<void>;
  submit(input?: string): Promise<void>;
  loadMore(): Promise<void>;
  retryDiscovery(): Promise<void>;
  cancelDiscovery(): void;
  acceptDisclosure(): Promise<boolean>;
  dismissDisclosure(): void;
  setArtifactProvider(providerId: ExtensionArtifactProviderId): Promise<boolean>;
  selectCatalogItem(item: ExtensionCatalogItem): boolean;
  loadCatalogDetail(storeId: string): Promise<ExtensionCatalogItem | undefined>;
  clearSelection(): void;
  selectProvider(providerId: ExtensionArtifactProviderId): boolean;
  startSession(request: ExtensionAcquisitionSessionCreateRequest): Promise<ExtensionAcquisitionSessionView | undefined>;
  startSelectedSession(options?: {
    purpose?: ExtensionAcquisitionSessionCreateRequest["purpose"];
    targetExtensionId?: string;
  }): Promise<ExtensionAcquisitionSessionView | undefined>;
  retrySession(): Promise<ExtensionAcquisitionSessionView | undefined>;
  restartWithSelectedProvider(): Promise<ExtensionAcquisitionSessionView | undefined>;
  cancelSession(): Promise<ExtensionAcquisitionSessionView | undefined>;
  confirm(request: ExtensionAcquisitionSessionConfirmRequest): Promise<ExtensionAcquisitionConfirmationResult | undefined>;
  retryStateRefresh(): Promise<boolean>;
  transitionUpdateProvider(
    extensionId: string,
    previousProviderId: ExtensionArtifactProviderId,
    requestedProviderId: ExtensionArtifactProviderId,
  ): Promise<ExtensionEntity | undefined>;
  reset(): void;
}

export type UseExtensionAcquisitionResult = {
  state: ExtensionAcquisitionState;
} & Pick<
  ExtensionAcquisitionController,
  | "setInput"
  | "refreshCapabilities"
  | "submit"
  | "loadMore"
  | "retryDiscovery"
  | "cancelDiscovery"
  | "acceptDisclosure"
  | "dismissDisclosure"
  | "setArtifactProvider"
  | "selectCatalogItem"
  | "loadCatalogDetail"
  | "clearSelection"
  | "selectProvider"
  | "startSession"
  | "startSelectedSession"
  | "retrySession"
  | "restartWithSelectedProvider"
  | "cancelSession"
  | "confirm"
  | "retryStateRefresh"
  | "transitionUpdateProvider"
  | "reset"
>;

export function createExtensionAcquisitionController(
  initialOptions: ExtensionAcquisitionControllerOptions,
): ExtensionAcquisitionController {
  return new ExtensionAcquisitionControllerImpl(initialOptions);
}

/** Subscribes a view to a controller it does not own. */
export function useExtensionAcquisition(controller: ExtensionAcquisitionController): UseExtensionAcquisitionResult {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  return useMemo(() => ({
    state,
    setInput: controller.setInput,
    refreshCapabilities: controller.refreshCapabilities,
    submit: controller.submit,
    loadMore: controller.loadMore,
    retryDiscovery: controller.retryDiscovery,
    cancelDiscovery: controller.cancelDiscovery,
    acceptDisclosure: controller.acceptDisclosure,
    dismissDisclosure: controller.dismissDisclosure,
    setArtifactProvider: controller.setArtifactProvider,
    selectCatalogItem: controller.selectCatalogItem,
    loadCatalogDetail: controller.loadCatalogDetail,
    clearSelection: controller.clearSelection,
    selectProvider: controller.selectProvider,
    startSession: controller.startSession,
    startSelectedSession: controller.startSelectedSession,
    retrySession: controller.retrySession,
    restartWithSelectedProvider: controller.restartWithSelectedProvider,
    cancelSession: controller.cancelSession,
    confirm: controller.confirm,
    retryStateRefresh: controller.retryStateRefresh,
    transitionUpdateProvider: controller.transitionUpdateProvider,
    reset: controller.reset,
  }), [controller, state]);
}

class ExtensionAcquisitionControllerImpl implements ExtensionAcquisitionController {
  private state: ExtensionAcquisitionState;

  private options: Required<Pick<ExtensionAcquisitionControllerOptions, "reloadState">>
    & Omit<ExtensionAcquisitionControllerOptions, "client" | "reloadState">
    & { client: ExtensionAcquisitionClient };

  private readonly listeners = new Set<() => void>();

  private sequence = 0;

  private suspended = false;

  private capabilitiesController?: AbortController;

  private discoveryController?: AbortController;

  private catalogDetailController?: AbortController;

  private sessionController?: AbortController;

  private updateProviderController?: AbortController;

  private settingsController?: AbortController;

  private settingsTail: Promise<unknown> = Promise.resolve();

  private confirmInFlight?: Promise<ExtensionAcquisitionConfirmationResult | undefined>;

  private refreshStateInFlight?: Promise<boolean>;

  private updateProviderInFlight?: Promise<ExtensionEntity | undefined>;

  constructor(options: ExtensionAcquisitionControllerOptions) {
    this.options = normalizeControllerOptions(options);
    this.state = createInitialExtensionAcquisitionState(options.settings);
  }

  readonly getState = (): ExtensionAcquisitionState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly activate = (): void => {
    this.suspended = false;
  };

  readonly dispose = (): void => {
    this.suspended = true;
    abortRequest(this.capabilitiesController);
    abortRequest(this.discoveryController);
    abortRequest(this.catalogDetailController);
    // The server may already be committing; confirmNow still has to reload the library afterwards.
    if (this.state.session.operation !== "confirming") abortRequest(this.sessionController);
    abortRequest(this.updateProviderController);
    abortRequest(this.settingsController);
    this.capabilitiesController = undefined;
    this.discoveryController = undefined;
    this.catalogDetailController = undefined;
    this.sessionController = undefined;
    this.updateProviderController = undefined;
    this.settingsController = undefined;
  };

  readonly updateOptions = (options: ExtensionAcquisitionControllerOptions): void => {
    this.options = normalizeControllerOptions(options);
  };

  readonly syncSettings = (settings: ExtensionAcquisitionSettings): void => {
    if (sameSettings(this.state.settings, settings)) return;
    this.dispatch({ type: "settings-synced", settings });
  };

  readonly setInput = (input: string): void => {
    this.dispatch({ type: "input-changed", input });
  };

  readonly refreshCapabilities = async (): Promise<void> => {
    if (this.suspended) return;
    abortRequest(this.capabilitiesController);
    const controller = new AbortController();
    this.capabilitiesController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    this.dispatch({ type: "capabilities-requested", sequence });
    try {
      const items = await client.capabilities(controller.signal);
      if (!this.isCurrentCapabilities(sequence, controller)) return;
      this.dispatch({ type: "capabilities-loaded", sequence, items });
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentCapabilities(sequence, controller)) return;
      this.dispatch({ type: "capabilities-failed", sequence, error: acquisitionFailure(error) });
    } finally {
      if (this.capabilitiesController === controller) this.capabilitiesController = undefined;
    }
  };

  readonly submit = async (input = this.state.input): Promise<void> => {
    if (this.suspended) return;
    const reference = classifyExtensionReference(input);
    if (reference.kind === "invalid") {
      this.failDiscoveryLocally("resolve", input, localAcquisitionFailure(reference.code));
      return;
    }
    if (reference.kind === "keyword") {
      if (
        this.state.settings.crxsosoDisclosureVersionAccepted
        < EXTENSION_ACQUISITION_DISCLOSURE_VERSION
      ) {
        this.dispatch({ type: "disclosure-required", query: reference.query });
        return;
      }
      await this.runSearch(reference.query, undefined, false);
      return;
    }
    await this.runResolution(input);
  };

  readonly loadMore = async (): Promise<void> => {
    const page = this.state.discovery.page;
    if (
      this.state.discovery.kind !== "search"
      || !page?.hasMore
      || !page.cursor
      || this.discoveryRequestActive()
    ) return;
    await this.runSearch(page.query, page.cursor, true);
  };

  readonly retryDiscovery = async (): Promise<void> => {
    if (this.discoveryRequestActive()) return;
    const discovery = this.state.discovery;
    if (discovery.kind === "search") {
      const cursorExpired = discovery.error?.code === "EXTENSION_CATALOG_CURSOR_EXPIRED"
        || discovery.error?.code === "EXTENSION_CATALOG_CURSOR_INVALID";
      // A stale/expired continuation cannot be retried verbatim. Restart the
      // submitted keyword search so the provider can issue a fresh cursor and
      // the user does not get trapped in the same pagination error.
      if (cursorExpired && discovery.page?.query) {
        await this.runSearch(discovery.page.query, undefined, false);
      } else if (discovery.page?.hasMore && discovery.page.cursor) {
        await this.runSearch(discovery.page.query, discovery.page.cursor, true);
      } else if (discovery.submittedInput) {
        await this.runSearch(discovery.submittedInput, undefined, false);
      }
      return;
    }
    if (discovery.kind === "resolve" && discovery.submittedInput) {
      await this.runResolution(discovery.submittedInput);
    }
  };

  readonly cancelDiscovery = (): void => {
    if (!this.discoveryRequestActive() && !this.discoveryController) return;
    abortRequest(this.discoveryController);
    this.discoveryController = undefined;
    this.dispatch({ type: "discovery-cancelled", sequence: this.nextSequence() });
  };

  readonly acceptDisclosure = async (): Promise<boolean> => {
    const query = this.state.disclosure.pendingQuery;
    if (!query) return false;
    if (
      this.state.settings.crxsosoDisclosureVersionAccepted
      >= EXTENSION_ACQUISITION_DISCLOSURE_VERSION
    ) {
      this.dispatch({ type: "disclosure-dismissed" });
      await this.runSearch(query, undefined, false);
      return true;
    }
    const saved = await this.persistSettingsPatch({
      crxsosoDisclosureVersionAccepted: EXTENSION_ACQUISITION_DISCLOSURE_VERSION,
    });
    if (!saved || this.suspended) return false;
    await this.runSearch(query, undefined, false);
    return true;
  };

  readonly dismissDisclosure = (): void => {
    this.dispatch({ type: "disclosure-dismissed" });
  };

  readonly setArtifactProvider = async (providerId: ExtensionArtifactProviderId): Promise<boolean> => {
    if (providerId !== "crxsoso" && providerId !== "chrome-web-store") return false;
    if (this.state.settings.artifactProviderId === providerId) return true;
    return this.persistSettingsPatch({ artifactProviderId: providerId });
  };

  readonly selectCatalogItem = (item: ExtensionCatalogItem): boolean => {
    const known = this.state.discovery.page?.items.find((candidate) => (
      candidate.storeId === item.storeId
      && candidate.observationId === item.observationId
    ));
    if (!known) return false;
    this.dispatch({
      type: "catalog-item-selected",
      item: known,
      selectedProviderId: preferredArtifactProvider(this.state.settings),
    });
    return true;
  };

  readonly clearSelection = (): void => {
    this.dispatch({ type: "catalog-selection-cleared" });
  };

  readonly loadCatalogDetail = async (storeId: string): Promise<ExtensionCatalogItem | undefined> => {
    if (this.suspended || !isCanonicalChromeExtensionId(storeId) || !this.options.client.detail) return undefined;
    abortRequest(this.catalogDetailController);
    const controller = new AbortController();
    this.catalogDetailController = controller;
    try {
      const item = await this.options.client.detail(storeId, controller.signal);
      if (controller.signal.aborted || this.suspended || this.catalogDetailController !== controller) return undefined;
      return item;
    } catch {
      return undefined;
    } finally {
      if (this.catalogDetailController === controller) this.catalogDetailController = undefined;
    }
  };

  readonly selectProvider = (providerId: ExtensionArtifactProviderId): boolean => {
    if (!artifactProviderEnabled(this.state.settings, providerId)) return false;
    // Exact resolution usually exposes the selected channel only. An
    // alternate channel is intentionally allowed after an explicit failure;
    // the server re-validates it when the new session is created.
    this.dispatch({ type: "provider-selected", providerId });
    return true;
  };

  readonly startSelectedSession = async (options: {
    purpose?: ExtensionAcquisitionSessionCreateRequest["purpose"];
    targetExtensionId?: string;
  } = {}): Promise<ExtensionAcquisitionSessionView | undefined> => {
    const selection = this.state.selection;
    const providerId = this.state.selectedProviderId;
    if (!selection || !providerId) {
      this.failSessionLocally(localAcquisitionFailure("ACQUISITION_PROVIDER_SELECTION_REQUIRED"));
      return undefined;
    }
    return this.startSession({
      namespace: "chrome-web-store",
      storeId: selection.storeId,
      artifactProviderId: providerId,
      purpose: options.purpose ?? "install",
      ...(options.targetExtensionId ? { targetExtensionId: options.targetExtensionId } : {}),
      ...(selection.catalogObservationId ? { catalogObservationId: selection.catalogObservationId } : {}),
    });
  };

  readonly startSession = async (
    request: ExtensionAcquisitionSessionCreateRequest,
  ): Promise<ExtensionAcquisitionSessionView | undefined> => {
    if (this.suspended) return undefined;
    if (!isCanonicalChromeExtensionId(request.storeId) || request.namespace !== "chrome-web-store") {
      this.failSessionLocally(localAcquisitionFailure("ACQUISITION_INPUT_UNSUPPORTED"));
      return undefined;
    }
    if (!artifactProviderEnabled(this.state.settings, request.artifactProviderId)) {
      this.failSessionLocally(localAcquisitionFailure("ARTIFACT_CHANNEL_DISABLED"), request);
      return undefined;
    }
    if (this.sessionBlocksReplacement()) {
      this.failSessionLocally(localAcquisitionFailure("ACQUISITION_SESSION_ACTIVE"));
      return undefined;
    }

    abortRequest(this.sessionController);
    const controller = new AbortController();
    this.sessionController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    this.dispatch({ type: "provider-selected", providerId: request.artifactProviderId });
    this.dispatch({ type: "session-requested", sequence, request });
    try {
      const view = await client.createSession(request, controller.signal);
      if (!this.isCurrentSession(sequence, controller)) {
        void client.cancelSession(view.sessionId).catch(() => undefined);
        return undefined;
      }
      this.dispatch({ type: "session-view-received", sequence, view });
      this.observeArtifactHealth(view);
      if (sessionViewNeedsPolling(view)) void this.pollSession(sequence, view.sessionId, controller, false);
      // Checking an installed extension never authorizes a package replacement.
      const automaticConfirmation = automaticSessionConfirmation(view, request);
      if (automaticConfirmation) void this.confirm(automaticConfirmation).catch(() => undefined);
      return view;
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentSession(sequence, controller)) return undefined;
      this.dispatch({ type: "session-failed", sequence, error: acquisitionFailure(error) });
      return undefined;
    }
  };

  readonly retrySession = async (): Promise<ExtensionAcquisitionSessionView | undefined> => {
    const { view, lastRequest } = this.state.session;
    if (view && sessionViewNeedsPolling(view)) {
      abortRequest(this.sessionController);
      const controller = new AbortController();
      this.sessionController = controller;
      const sequence = this.nextSequence();
      this.dispatch({ type: "session-resumed", sequence });
      void this.pollSession(sequence, view.sessionId, controller, true);
      return view;
    }
    if (!lastRequest) return undefined;
    return this.startSession(lastRequest);
  };

  readonly restartWithSelectedProvider = async (): Promise<ExtensionAcquisitionSessionView | undefined> => {
    const request = this.state.session.lastRequest;
    const providerId = this.state.selectedProviderId;
    if (!request || !providerId) return undefined;
    return this.startSession({ ...request, artifactProviderId: providerId });
  };

  readonly cancelSession = async (): Promise<ExtensionAcquisitionSessionView | undefined> => {
    const view = this.state.session.view;
    abortRequest(this.sessionController);
    this.sessionController = undefined;
    const sequence = this.nextSequence();
    this.dispatch({ type: "session-cancel-requested", sequence });
    if (!view) {
      this.dispatch({
        type: "session-failed",
        sequence,
        error: localAcquisitionFailure("ACQUISITION_REQUEST_CANCELLED"),
      });
      return undefined;
    }
    if (view.status === "consumed" || view.status === "cancelled" || view.status === "expired") {
      this.dispatch({ type: "session-view-received", sequence, view });
      return view;
    }
    const controller = new AbortController();
    this.sessionController = controller;
    const client = this.options.client;
    try {
      const cancelled = await client.cancelSession(view.sessionId, controller.signal);
      if (!this.isCurrentSession(sequence, controller)) return undefined;
      this.dispatch({ type: "session-view-received", sequence, view: cancelled });
      return cancelled;
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentSession(sequence, controller)) return undefined;
      const failure = acquisitionFailure(error);
      const ended = endedSessionView(view, failure, "cancelled");
      if (ended) {
        await this.endSession(sequence, ended);
        return ended;
      }
      this.dispatch({ type: "session-failed", sequence, error: failure });
      return undefined;
    }
  };

  readonly confirm = (
    request: ExtensionAcquisitionSessionConfirmRequest,
  ): Promise<ExtensionAcquisitionConfirmationResult | undefined> => {
    if (this.confirmInFlight) return this.confirmInFlight;
    const pending = this.confirmNow(request);
    this.confirmInFlight = pending;
    void pending.then(() => {
      if (this.confirmInFlight === pending) this.confirmInFlight = undefined;
    }, () => {
      if (this.confirmInFlight === pending) this.confirmInFlight = undefined;
    });
    return pending;
  };

  readonly retryStateRefresh = (): Promise<boolean> => {
    if (this.refreshStateInFlight) return this.refreshStateInFlight;
    const pending = this.retryStateRefreshNow();
    this.refreshStateInFlight = pending;
    void pending.then(() => {
      if (this.refreshStateInFlight === pending) this.refreshStateInFlight = undefined;
    }, () => {
      if (this.refreshStateInFlight === pending) this.refreshStateInFlight = undefined;
    });
    return pending;
  };

  readonly transitionUpdateProvider = (
    extensionId: string,
    previousProviderId: ExtensionArtifactProviderId,
    requestedProviderId: ExtensionArtifactProviderId,
  ): Promise<ExtensionEntity | undefined> => {
    if (previousProviderId === requestedProviderId) return Promise.resolve(undefined);
    if (this.updateProviderInFlight) return this.updateProviderInFlight;
    const pending = this.transitionUpdateProviderNow(extensionId, previousProviderId, requestedProviderId);
    this.updateProviderInFlight = pending;
    void pending.then(() => {
      if (this.updateProviderInFlight === pending) this.updateProviderInFlight = undefined;
    }, () => {
      if (this.updateProviderInFlight === pending) this.updateProviderInFlight = undefined;
    });
    return pending;
  };

  readonly reset = (): void => {
    this.cancelDiscovery();
    abortRequest(this.sessionController);
    this.sessionController = undefined;
    this.dispatch({ type: "reset-workflow" });
  };

  private dispatch(action: Parameters<typeof extensionAcquisitionReducer>[1]): void {
    if (this.suspended) return;
    const next = extensionAcquisitionReducer(this.state, action);
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private async runSearch(query: string, cursor: string | undefined, append: boolean): Promise<void> {
    if (this.suspended) return;
    if (
      this.state.settings.crxsosoDisclosureVersionAccepted
      < EXTENSION_ACQUISITION_DISCLOSURE_VERSION
    ) {
      this.dispatch({ type: "disclosure-required", query });
      return;
    }
    abortRequest(this.discoveryController);
    const controller = new AbortController();
    this.discoveryController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    this.dispatch({ type: "discovery-requested", sequence, kind: "search", submittedInput: query, append });
    try {
      const page = await client.search({ query, ...(cursor ? { cursor } : {}) }, controller.signal);
      if (!this.isCurrentDiscovery(sequence, controller)) return;
      this.dispatch({ type: "search-loaded", sequence, page, append });
      this.dispatch({
        type: "capability-health-observed",
        capabilityId: "crxsoso-search",
        status: "healthy",
        checkedAt: this.options.now?.() ?? new Date().toISOString(),
      });
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentDiscovery(sequence, controller)) return;
      const failure = acquisitionFailure(error);
      this.dispatch({ type: "discovery-failed", sequence, error: failure });
      this.dispatch({
        type: "capability-health-observed",
        capabilityId: "crxsoso-search",
        status: "unavailable",
        checkedAt: this.options.now?.() ?? new Date().toISOString(),
      });
    } finally {
      if (this.discoveryController === controller) this.discoveryController = undefined;
    }
  }

  private async runResolution(input: string): Promise<void> {
    if (this.suspended) return;
    const reference = classifyExtensionReference(input);
    if (reference.kind !== "canonical") {
      this.failDiscoveryLocally(
        "resolve",
        input,
        localAcquisitionFailure(reference.kind === "invalid" ? reference.code : "ACQUISITION_INPUT_UNSUPPORTED"),
      );
      return;
    }
    abortRequest(this.discoveryController);
    const controller = new AbortController();
    this.discoveryController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    this.dispatch({ type: "discovery-requested", sequence, kind: "resolve", submittedInput: input, append: false });
    try {
      const resolution = await client.resolve({ input }, controller.signal);
      if (!this.isCurrentDiscovery(sequence, controller)) return;
      this.dispatch({
        type: "reference-resolved",
        sequence,
        resolution,
        selectedProviderId: preferredArtifactProvider(this.state.settings, resolution.offers),
      });
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentDiscovery(sequence, controller)) return;
      this.dispatch({ type: "discovery-failed", sequence, error: acquisitionFailure(error) });
    } finally {
      if (this.discoveryController === controller) this.discoveryController = undefined;
    }
  }

  private persistSettingsPatch(patch: Partial<ExtensionAcquisitionSettings>): Promise<boolean> {
    const run = this.settingsTail.then(async () => {
      if (this.suspended) return false;
      const previous = this.state.settings;
      const optimistic = { ...previous, ...patch };
      const sequence = this.nextSequence();
      const controller = new AbortController();
      this.settingsController = controller;
      this.dispatch({ type: "settings-requested", sequence, settings: optimistic });
      try {
        const persisted = this.options.persistSettings
          ? await this.options.persistSettings(patch, controller.signal)
          : await this.options.client.saveSettings(patch, controller.signal);
        if (controller.signal.aborted || this.suspended) return false;
        const settings = persistedAcquisitionSettings(persisted, optimistic);
        this.dispatch({ type: "settings-saved", sequence, settings });
        return true;
      } catch (error) {
        if (controller.signal.aborted || this.suspended) return false;
        this.dispatch({ type: "settings-failed", sequence, settings: previous, error: acquisitionFailure(error) });
        return false;
      } finally {
        if (this.settingsController === controller) this.settingsController = undefined;
      }
    });
    this.settingsTail = run.catch(() => undefined);
    return run;
  }

  private async pollSession(
    sequence: number,
    sessionId: string,
    controller: AbortController,
    immediate: boolean,
  ): Promise<void> {
    let requestImmediately = immediate;
    const client = this.options.client;
    try {
      while (this.isCurrentSession(sequence, controller)) {
        if (!requestImmediately) {
          await (this.options.pollDelay ?? abortableDelay)(
            this.options.pollIntervalMs ?? DEFAULT_SESSION_POLL_INTERVAL_MS,
            controller.signal,
          );
        }
        requestImmediately = false;
        if (!this.isCurrentSession(sequence, controller)) return;
        const view = await client.getSession(sessionId, controller.signal);
        if (!this.isCurrentSession(sequence, controller)) return;
        this.dispatch({ type: "session-view-received", sequence, view });
        this.observeArtifactHealth(view);
        const request = this.state.session.lastRequest;
        const automaticConfirmation = request
          ? automaticSessionConfirmation(view, request)
          : undefined;
        if (automaticConfirmation) void this.confirm(automaticConfirmation).catch(() => undefined);
        if (!sessionViewNeedsPolling(view)) return;
      }
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentSession(sequence, controller)) return;
      const failure = acquisitionFailure(error);
      const ended = this.state.session.view && endedSessionView(this.state.session.view, failure, "expired");
      if (ended) await this.endSession(sequence, ended);
      else this.dispatch({ type: "session-failed", sequence, error: failure });
    }
  }

  private async endSession(sequence: number, view: ExtensionAcquisitionSessionView): Promise<void> {
    this.dispatch({ type: "session-view-received", sequence, view });
    // Its commit may have landed without this client hearing about it, so the library decides.
    await this.options.reloadState().catch(() => undefined);
  }

  private async confirmNow(
    request: ExtensionAcquisitionSessionConfirmRequest,
  ): Promise<ExtensionAcquisitionConfirmationResult | undefined> {
    const view = this.state.session.view;
    if (!view || view.status !== "ready") {
      this.failSessionLocally(localAcquisitionFailure("ACQUISITION_CONFIRMATION_NOT_READY"));
      return undefined;
    }
    abortRequest(this.sessionController);
    const controller = new AbortController();
    this.sessionController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    const reloadState = this.options.reloadState;
    this.dispatch({ type: "session-confirm-requested", sequence });
    try {
      const result = await client.confirmSession(view.sessionId, request, controller.signal);
      if (!this.isCurrentSession(sequence, controller)) {
        await reloadState().catch(() => undefined);
        return undefined;
      }
      this.dispatch({ type: "session-confirmed", sequence, result });
      try {
        await reloadState();
      } catch (error) {
        if (this.isCurrentSession(sequence, controller)) {
          this.dispatch({ type: "session-refresh-failed", sequence, error: {
            ...acquisitionFailure(error),
            code: "ACQUISITION_STATE_REFRESH_FAILED",
          } });
        }
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentSession(sequence, controller)) {
        // The outcome of a request that was already sent is unknown here, so the library decides.
        await reloadState().catch(() => undefined);
        return undefined;
      }
      const failure = acquisitionFailure(error);
      const ended = endedSessionView(view, failure, "expired");
      if (ended) {
        await this.endSession(sequence, ended);
        return undefined;
      }
      if (failure.code === "ACQUISITION_PERMISSION_INCREASE") {
        // The installed row changed since the report was built; the refreshed report carries the
        // permissions the user is now asked to approve.
        const refreshed = await client.getSession(view.sessionId, controller.signal).catch(() => undefined);
        if (!this.isCurrentSession(sequence, controller)) return undefined;
        if (refreshed) this.dispatch({ type: "session-view-received", sequence, view: refreshed });
      }
      this.dispatch({ type: "session-failed", sequence, error: failure });
      // Without an API error code the response was lost, not refused, and the commit may have landed.
      if (!failure.code) await reloadState().catch(() => undefined);
      return undefined;
    }
  }

  private async retryStateRefreshNow(): Promise<boolean> {
    const session = this.state.session;
    if (!session.refreshError || session.view?.status !== "consumed") return false;
    const sequence = session.sequence;
    const reloadState = this.options.reloadState;
    this.dispatch({ type: "session-refresh-requested", sequence });
    try {
      await reloadState();
      if (!this.isCurrentSessionRefresh(sequence)) return false;
      this.dispatch({ type: "session-refresh-succeeded", sequence });
      return true;
    } catch (error) {
      if (!this.isCurrentSessionRefresh(sequence)) return false;
      this.dispatch({
        type: "session-refresh-failed",
        sequence,
        error: { ...acquisitionFailure(error), code: "ACQUISITION_STATE_REFRESH_FAILED" },
      });
      return false;
    }
  }

  private async transitionUpdateProviderNow(
    extensionId: string,
    previousProviderId: ExtensionArtifactProviderId,
    requestedProviderId: ExtensionArtifactProviderId,
  ): Promise<ExtensionEntity | undefined> {
    if (!artifactProviderEnabled(this.state.settings, requestedProviderId)) {
      const sequence = this.nextSequence();
      this.dispatch({
        type: "update-provider-requested",
        sequence,
        extensionId,
        previousProviderId,
        requestedProviderId,
      });
      this.dispatch({
        type: "update-provider-failed",
        sequence,
        error: localAcquisitionFailure("ARTIFACT_CHANNEL_DISABLED"),
      });
      return undefined;
    }
    abortRequest(this.updateProviderController);
    const controller = new AbortController();
    this.updateProviderController = controller;
    const sequence = this.nextSequence();
    const client = this.options.client;
    const reloadState = this.options.reloadState;
    this.dispatch({
      type: "update-provider-requested",
      sequence,
      extensionId,
      previousProviderId,
      requestedProviderId,
    });
    try {
      const extension = await client.transitionUpdateProvider(extensionId, requestedProviderId, controller.signal);
      if (!this.isCurrentUpdateProvider(sequence, controller)) return undefined;
      this.dispatch({ type: "update-provider-saved", sequence, extension });
      try {
        await reloadState();
      } catch (error) {
        if (this.isCurrentUpdateProvider(sequence, controller)) {
          this.dispatch({
            type: "update-provider-refresh-failed",
            sequence,
            error: { ...acquisitionFailure(error), code: "ACQUISITION_STATE_REFRESH_FAILED" },
          });
        }
      }
      return extension;
    } catch (error) {
      if (controller.signal.aborted || !this.isCurrentUpdateProvider(sequence, controller)) return undefined;
      this.dispatch({ type: "update-provider-failed", sequence, error: acquisitionFailure(error) });
      return undefined;
    } finally {
      if (this.updateProviderController === controller) this.updateProviderController = undefined;
    }
  }

  private failDiscoveryLocally(
    kind: "search" | "resolve",
    submittedInput: string,
    error: ExtensionAcquisitionFailure,
    append = false,
  ): void {
    abortRequest(this.discoveryController);
    this.discoveryController = undefined;
    const sequence = this.nextSequence();
    this.dispatch({ type: "discovery-requested", sequence, kind, submittedInput, append });
    this.dispatch({ type: "discovery-failed", sequence, error });
  }

  private failSessionLocally(
    error: ExtensionAcquisitionFailure,
    request?: ExtensionAcquisitionSessionCreateRequest,
  ): void {
    const sequence = this.nextSequence();
    if (request) {
      this.dispatch({ type: "session-requested", sequence, request });
    } else {
      this.dispatch({ type: "session-resumed", sequence });
    }
    this.dispatch({ type: "session-failed", sequence, error });
  }

  private observeArtifactHealth(view: ExtensionAcquisitionSessionView): void {
    const capabilityId = view.selectedProviderId === "chrome-web-store" ? "google-artifact" : "crxsoso-artifact";
    if (view.status === "ready" || view.status === "consumed") {
      this.dispatch({
        type: "capability-health-observed",
        capabilityId,
        status: "healthy",
        checkedAt: view.updatedAt,
      });
    } else if (view.status === "rejected") {
      this.dispatch({
        type: "capability-health-observed",
        capabilityId,
        status: "unavailable",
        checkedAt: view.updatedAt,
        errorCode: view.error?.code,
      });
    }
  }

  private discoveryRequestActive(): boolean {
    return this.state.discovery.status === "loading" || this.state.discovery.status === "loading-more";
  }

  private sessionBlocksReplacement(): boolean {
    const { operation, view } = this.state.session;
    if (operation === "starting" || operation === "cancelling" || operation === "confirming") return true;
    return Boolean(view && (sessionViewNeedsPolling(view) || view.status === "ready"));
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private isCurrentCapabilities(sequence: number, controller: AbortController): boolean {
    return !this.suspended
      && this.capabilitiesController === controller
      && this.state.capabilities.sequence === sequence;
  }

  private isCurrentDiscovery(sequence: number, controller: AbortController): boolean {
    return !this.suspended
      && this.discoveryController === controller
      && this.state.discovery.sequence === sequence;
  }

  private isCurrentSession(sequence: number, controller: AbortController): boolean {
    return !this.suspended
      && this.sessionController === controller
      && this.state.session.sequence === sequence;
  }

  private isCurrentUpdateProvider(sequence: number, controller: AbortController): boolean {
    return !this.suspended
      && this.updateProviderController === controller
      && this.state.updateProvider.sequence === sequence;
  }

  private isCurrentSessionRefresh(sequence: number): boolean {
    return !this.suspended
      && this.state.session.sequence === sequence
      && this.state.session.view?.status === "consumed";
  }
}

function normalizeControllerOptions(
  options: ExtensionAcquisitionControllerOptions,
): ExtensionAcquisitionControllerImpl["options"] {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SESSION_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
    throw new TypeError("Extension acquisition poll interval must be a non-negative finite number.");
  }
  return {
    ...options,
    client: options.client ?? extensionAcquisitionClient,
    pollIntervalMs,
  };
}

function persistedAcquisitionSettings(
  value: AppSettings | ExtensionAcquisitionSettings | void,
  fallback: ExtensionAcquisitionSettings,
): ExtensionAcquisitionSettings {
  if (!value) return { ...fallback };
  const candidate = "extensionAcquisition" in value ? value.extensionAcquisition : value;
  if (
    (candidate.artifactProviderId !== "crxsoso" && candidate.artifactProviderId !== "chrome-web-store")
    || !Number.isSafeInteger(candidate.crxsosoDisclosureVersionAccepted)
    || candidate.crxsosoDisclosureVersionAccepted < 0
    || candidate.crxsosoDisclosureVersionAccepted > EXTENSION_ACQUISITION_DISCLOSURE_VERSION
  ) return { ...fallback };
  return {
    artifactProviderId: candidate.artifactProviderId,
    crxsosoDisclosureVersionAccepted: candidate.crxsosoDisclosureVersionAccepted,
  };
}

function localAcquisitionFailure(code: string): ExtensionAcquisitionFailure {
  return { code, message: code };
}

/**
 * Return the only confirmation that can be safely implicit in the UI.
 *
 * The server still performs the authoritative preflight and validates this
 * request (including the final provider CAS) before committing anything. We
 * deliberately do not auto-confirm permission increases or install conflicts:
 * those cases require an explicit user decision in the panel.
 */
function automaticSessionConfirmation(
  view: ExtensionAcquisitionSessionView,
  request: ExtensionAcquisitionSessionCreateRequest,
): ExtensionAcquisitionSessionConfirmRequest | undefined {
  if (view.status !== "ready" || !view.report || view.report.permissionApproval) return undefined;
  const conflicts = view.report.conflicts ?? [];
  return request.purpose === "install" && view.purpose === "install" && conflicts.length === 0
    ? { disposition: "create" }
    : undefined;
}

/**
 * The cached view is only the server's last answer. Once the server refuses to go on with the session, the
 * view has to be terminal too: left as `ready` it could not be confirmed, cancelled or replaced any more.
 */
function endedSessionView(
  view: ExtensionAcquisitionSessionView,
  { code, message }: ExtensionAcquisitionFailure,
  goneStatus: "cancelled" | "expired",
): ExtensionAcquisitionSessionView | undefined {
  switch (code) {
    case "ACQUISITION_SESSION_NOT_FOUND":
    case "ACQUISITION_EXPIRED":
      return { ...view, status: goneStatus, error: goneStatus === "expired" ? { code, message } : undefined };
    case "ACQUISITION_SESSION_CONSUMED":
      return { ...view, status: "consumed", error: undefined };
    case "ACQUISITION_RECONCILIATION_REQUIRED":
      // Only the next start can settle this commit, so there is nothing left to wait for here.
      return { ...view, status: "rejected", error: { code, message } };
    default:
      return undefined;
  }
}

function acquisitionFailure(error: unknown): ExtensionAcquisitionFailure {
  if (error instanceof Error) {
    const code = typeof (error as { code?: unknown }).code === "string"
      ? (error as unknown as { code: string }).code
      : undefined;
    return { ...(code ? { code } : {}), message: error.message };
  }
  return { message: String(error) };
}

function sameSettings(left: ExtensionAcquisitionSettings, right: ExtensionAcquisitionSettings): boolean {
  return left.artifactProviderId === right.artifactProviderId
    && left.crxsosoDisclosureVersionAccepted === right.crxsosoDisclosureVersionAccepted;
}

function abortRequest(controller: AbortController | undefined): void {
  if (controller && !controller.signal.aborted) {
    controller.abort(new DOMException("Request was aborted", "AbortError"));
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Request was aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Request was aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Kept as an explicit factory alias for consumers that want a fresh client in tests or embedded views.
export { createExtensionAcquisitionClient };
