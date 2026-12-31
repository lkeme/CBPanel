import { useEffect, useRef, useState } from "react";
import type React from "react";

import { isComposingInput } from "./choice-list";

type DraftInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "defaultValue" | "onBlur" | "onChange" | "onKeyDown" | "value"
> & {
  /** What is stored. Shown whenever nothing is being typed. */
  value: string;
  /** Receives the finished text, and only when it differs from `value`. */
  onCommit: (value: string) => void;
  /** Returns why the text cannot be stored, or nothing when it can. */
  validate?: (value: string) => string | undefined;
  /** Rejected text goes back to `value` instead of staying in the field to be corrected. */
  revertInvalid?: boolean;
  /** Takes over showing the validation message, for layouts where it cannot follow the input. */
  onErrorChange?: (error: string) => void;
};

/**
 * An input for values that are validated or normalised when stored.
 *
 * Saving on every keystroke fed the half-typed text through that normalisation and put the result back
 * into the field, so partial URLs vanished and "18" became "122" on the way. The text stays local here
 * until blur, Enter or unmount, and the stored value is shown again afterwards.
 */
export function DraftInput({ onCommit, onErrorChange, revertInvalid = false, validate, value, ...props }: DraftInputProps) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  // Outlives the render that scheduled it, so Enter followed by the blur it causes commits once.
  const pendingRef = useRef<string | null>(null);
  const latestRef = useRef({ onCommit, validate, value });
  latestRef.current = { onCommit, validate, value };

  function setPending(next: string | null) {
    pendingRef.current = next;
    setText(next);
  }

  function showError(next: string) {
    setError(next);
    onErrorChange?.(next);
  }

  function commit() {
    const pending = pendingRef.current;
    if (pending === null) return;
    const latest = latestRef.current;
    const issue = pending === latest.value ? undefined : latest.validate?.(pending);
    if (issue) {
      showError(issue);
      if (revertInvalid) setPending(null);
      return;
    }
    setPending(null);
    showError("");
    if (pending !== latest.value) latest.onCommit(pending);
  }

  // Unmounting does not reliably blur, so a drawer or tab that goes away saves what was typed.
  useEffect(() => () => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    const latest = latestRef.current;
    if (pending === null || pending === latest.value || latest.validate?.(pending)) return;
    latest.onCommit(pending);
  }, []);

  return (
    <>
      <input
        {...props}
        aria-invalid={Boolean(error) || undefined}
        value={text ?? value}
        onBlur={commit}
        onChange={(event) => {
          setPending(event.target.value);
          if (error) showError("");
          // Spinner arrows, arrow keys and the wheel step a number without an input type. Each step is
          // already a complete value, and font sizes are picked by watching the page follow.
          if (props.type === "number" && !(event.nativeEvent as InputEvent).inputType) commit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isComposingInput(event)) commit();
        }}
      />
      {error && !onErrorChange && <span className="field-error" role="alert">{error}</span>}
    </>
  );
}

/** The same for a stored number. Out-of-range input is left to the store's own clamping; no number reverts. */
export function DraftNumberInput({
  onCommit,
  value,
  ...props
}: Omit<DraftInputProps, "onCommit" | "onErrorChange" | "revertInvalid" | "type" | "validate" | "value"> & {
  onCommit: (value: number) => void;
  value: number;
}) {
  return (
    <DraftInput
      {...props}
      type="number"
      value={String(value)}
      onCommit={(text) => {
        const next = Number(text);
        if (text.trim() && Number.isFinite(next) && next !== value) onCommit(next);
      }}
    />
  );
}
