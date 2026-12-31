import type { BrowserProfile } from "../../shared/profile";

/**
 * What the editor should do with its draft once the selection or the stored records change.
 *
 * - `skip`: leave draft, selection and preflight untouched.
 * - `clear`: nothing is stored, so there is nothing to edit.
 * - `keep`: settle the selection on `selectedId` but leave the draft alone — it holds unsaved edits.
 * - `rebase`: the record changed under unsaved edits; continue with `draft`, which has both.
 * - `adopt`: rebuild the draft from `profile`.
 *
 * `rebase` and `adopt` also make `profile` the new baseline.
 */
export type DraftSyncPlan =
  | { action: "skip" }
  | { action: "clear" }
  | { action: "keep"; selectedId: string }
  | { action: "rebase"; selectedId: string; draft: BrowserProfile; profile: BrowserProfile }
  | { action: "adopt"; selectedId: string; profile: BrowserProfile };

/** A profile field the user can type into: everything the editor form owns. */
export type EditableProfile = Omit<BrowserProfile, "createdAt" | "id" | "updatedAt">;

/**
 * Decides whether a stored record may overwrite the draft in the editor.
 *
 * The panel re-reads the whole state every 1.8s while a session runs, so "the store changed" is no
 * signal that the user wants their form reset — usually it only means a session status moved. The draft
 * is therefore rebuilt only when it does not belong to the selected record, or when the user has not
 * edited it.
 *
 * "Edited" is judged against `baseline`, the stored record the draft was cloned from, not against the
 * record as it is now: a batch edit or a group merge changes the latter, and an untouched draft judged by
 * it would look edited, stay stale, and be written back over that change by the next save.
 *
 * Detecting a selection change needs no previous-selection bookkeeping: picking another row leaves the
 * draft carrying the previously selected id, which is exactly the mismatch that triggers a rebuild.
 */
export function planDraftSync({
  baseline,
  draft,
  draftIsNew,
  profiles,
  selectedId,
}: {
  baseline: BrowserProfile | null;
  draft: BrowserProfile | null;
  draftIsNew: boolean;
  profiles: BrowserProfile[] | undefined;
  selectedId: string;
}): DraftSyncPlan {
  // An unsaved new profile has no stored counterpart at all, so nothing here applies to it.
  if (draftIsNew) return { action: "skip" };
  if (!profiles?.length) return { action: "clear" };
  // An empty id is the initial state, not a deleted selection. Keep the table unselected until the user
  // picks an environment; an existing id that disappeared still falls back below so deletion recovery
  // keeps the editor pointed at a real record.
  if (!selectedId && !draft) return { action: "skip" };
  // A selection pointing at a record that is gone (deleted environment) falls back to the first one,
  // which is what the table shows in that situation.
  const selected = profiles.find((profile) => profile.id === selectedId) ?? profiles[0];
  if (!selected) return { action: "skip" };
  if (draft?.id === selected.id) {
    const known = baseline?.id === selected.id ? baseline : selected;
    if (hasUnsavedEdits(draft, known) && hasUnsavedEdits(draft, selected)) {
      if (!hasUnsavedEdits(known, selected)) return { action: "keep", selectedId: selected.id };
      return { action: "rebase", selectedId: selected.id, draft: rebaseDraft(draft, known, selected), profile: selected };
    }
  }
  return { action: "adopt", selectedId: selected.id, profile: selected };
}

/**
 * The draft to continue with once `sent` was stored as `saved`, or null when the editor has moved on to
 * another draft. Whatever was typed while the request was running is kept on top of the saved record.
 */
export function draftAfterSave({
  current,
  saved,
  sent,
}: {
  current: BrowserProfile | null;
  saved: BrowserProfile;
  sent: BrowserProfile;
}): BrowserProfile | null {
  return current?.id === sent.id ? rebaseDraft(current, sent, saved) : null;
}

/** `stored`, with every field the user changed since `baseline` taken from the draft. */
function rebaseDraft(draft: BrowserProfile, baseline: BrowserProfile, stored: BrowserProfile): BrowserProfile {
  const before: Record<string, unknown> = editableSnapshot(baseline);
  const edits = Object.entries(editableSnapshot(draft)).filter(([key, value]) => !deepEqual(value, before[key]));
  return structuredClone({ ...stored, ...Object.fromEntries(edits) });
}

/**
 * True when closing the editor would throw away something the user entered. A saved environment never
 * qualifies: its draft outlives the drawer. `initial` is the draft as "New" created it.
 */
export function newDraftNeedsDiscardPrompt({
  draft,
  draftIsNew,
  initial,
  proxyPicked = false,
}: {
  draft: BrowserProfile | null;
  draftIsNew: boolean;
  initial: BrowserProfile | null;
  proxyPicked?: boolean;
}): boolean {
  if (!draftIsNew || !draft) return false;
  return proxyPicked || !initial || initial.id !== draft.id || hasUnsavedEdits(draft, initial);
}

/**
 * True when the draft holds a value the stored record does not.
 *
 * `updatedAt` is left out of the comparison: the save path stamps it and the server rewrites it, so a
 * refreshed record can carry a newer timestamp for a change the user never typed. Treating that as an
 * edit would mark the draft dirty forever and permanently cut the editor off from remote data. `id` and
 * `createdAt` never change for a record. What remains is exactly the fields the form writes.
 */
export function hasUnsavedEdits(draft: BrowserProfile, stored: BrowserProfile): boolean {
  return !deepEqual(editableSnapshot(draft), editableSnapshot(stored));
}

/**
 * Returning `EditableProfile` is the point: a field added to `BrowserProfile` later fails to compile
 * here until it is either compared or deliberately excluded.
 */
function editableSnapshot({
  createdAt: _createdAt,
  id: _id,
  updatedAt: _updatedAt,
  ...editable
}: BrowserProfile): EditableProfile {
  return editable;
}

/**
 * A missing key and an explicit `undefined` count as equal, because a record that travelled through the
 * API lost its `undefined` fields (`detectionChecks[].checkedAt`) while a locally built draft still has
 * them, and that difference is not an edit.
 */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
