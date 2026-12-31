/**
 * Fits untyped input (an import file, a stored row, a request body) to the shape of `base`. The
 * readers call `.trim()` and do arithmetic without checking, so a null or an object in one nested
 * field would otherwise throw far away from the import that let it in, including during a render.
 *
 * A number is accepted for a text field because scripts write `"port": 1080`. Keys that `base` does
 * not know pass through; dropping retired ones is the normalizers' job.
 */
export function coerceFields<T extends object>(base: T, input: unknown): Partial<T> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const expected = base as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    switch (typeof expected[key]) {
      case "string":
        if (typeof value === "string") result[key] = value;
        else if (typeof value === "number" && Number.isFinite(value)) result[key] = String(value);
        break;
      case "number":
        if (typeof value === "number") result[key] = value;
        else if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) result[key] = Number(value);
        break;
      case "boolean":
        if (typeof value === "boolean") result[key] = value;
        break;
      default:
        result[key] = value;
    }
  }
  return result as Partial<T>;
}

export function stringItems(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : fallback;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}
