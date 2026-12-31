import { useCallback, useEffect, useRef } from "react";

import type {
  createExtensionAcquisitionController,
  ExtensionAcquisitionController,
  ExtensionAcquisitionControllerOptions,
} from "./useExtensionAcquisition";

/** Hands out the one controller of the application, created by the first view that asks for it. */
export type ExtensionAcquisitionOwner = (create: typeof createExtensionAcquisitionController) => ExtensionAcquisitionController;

/**
 * Owns the controller for as long as the calling component lives. The final step of an install is sent
 * by the client, so this belongs to the application root: a view that unmounts while a package is still
 * downloading must not take the install with it. The owner does not re-render on acquisition progress.
 *
 * Only types come from the controller's module. Its code is large and the registry view, which is loaded
 * on demand, is its only user, so that view brings the factory along instead of the entry chunk.
 */
export function useExtensionAcquisitionOwner(options: ExtensionAcquisitionControllerOptions): ExtensionAcquisitionOwner {
  const controllerRef = useRef<ExtensionAcquisitionController | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  controllerRef.current?.updateOptions(options);

  useEffect(() => {
    controllerRef.current?.activate();
    return () => controllerRef.current?.dispose();
  }, []);

  useEffect(() => {
    controllerRef.current?.syncSettings(options.settings);
  }, [
    options.settings.artifactProviderId,
    options.settings.crxsosoDisclosureVersionAccepted,
  ]);

  return useCallback((create) => (controllerRef.current ??= create(optionsRef.current)), []);
}
