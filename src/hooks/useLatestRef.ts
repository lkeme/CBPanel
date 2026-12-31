import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * The committed value of a state, for code that resumes after an `await`: by then the closure it runs in
 * belongs to an older render. A layout effect, so it is current before any passive effect or event.
 */
export function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}
