import { hasUnsavedEdits } from "../components/profiles/draftSync";
import type { WorkbenchView } from "../components/registry/registryStats";
import type { BrowserProfile } from "../shared/profile";

/**
 * Whether something that finished in the background may select `profileId` and open its details.
 *
 * Selecting another environment replaces the editor's draft, so this is refused while a different one is
 * being edited or still holds unsaved edits. The settings and column drawers are not closed for it either.
 */
export function mayRevealProfile({
  baseline,
  draft,
  draftIsNew,
  drawerMode,
  profileId,
}: {
  baseline: BrowserProfile | null;
  draft: BrowserProfile | null;
  draftIsNew: boolean;
  drawerMode: "edit" | "settings" | "details" | "columns" | null;
  profileId: string;
}): boolean {
  if (drawerMode === "settings" || drawerMode === "columns") return false;
  if (!draft || draft.id === profileId) return true;
  if (draftIsNew || drawerMode === "edit") return false;
  return baseline?.id !== draft.id || !hasUnsavedEdits(draft, baseline);
}

/**
 * Where the workbench goes when the core turns out to be installed or missing; null to stay. Ask only
 * when that answer changes: the binary info is polled about once a second during a core operation, and
 * asking on every poll keeps pushing the user off the page they opened.
 */
export function viewForCoreInstallState(
  installed: boolean,
  view: WorkbenchView,
  drawerOpen: boolean,
): WorkbenchView | null {
  if (drawerOpen) return null;
  if (!installed && view === "profiles") return "runtimeCheck";
  if (installed && view === "runtimeCheck") return "profiles";
  return null;
}
