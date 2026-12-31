import { isIP } from "node:net";

import type { ExtensionPermissionDeclaration } from "./extensionPermissionDiff";

type NormalizedPermissionDeclaration = {
  permissions: string[];
  hostPermissions: string[];
  optionalPermissions: string[];
  optionalHostPermissions: string[];
};

export function isChromeMatchPattern(value: string): boolean {
  if (value === "<all_urls>") return true;
  const schemeSeparator = value.indexOf("://");
  if (schemeSeparator <= 0) return false;
  const scheme = value.slice(0, schemeSeparator).toLowerCase();
  if (
    scheme !== "*"
    && scheme !== "http"
    && scheme !== "https"
    && scheme !== "file"
    && scheme !== "ftp"
    && scheme !== "chrome"
  ) {
    return false;
  }
  const authorityAndPath = value.slice(schemeSeparator + 3);
  const pathStart = authorityAndPath.indexOf("/");
  if (pathStart < 0) return false;
  const authority = authorityAndPath.slice(0, pathStart);
  const resourcePath = authorityAndPath.slice(pathStart);
  if (!isValidMatchPatternPath(resourcePath)) return false;
  if (scheme === "file") return authority === "";
  return isValidMatchPatternHost(stripMatchPatternPort(authority));
}

/**
 * MV2 manifests list host patterns inside `permissions`. Rows written by the package preflight hold
 * them as host permissions, rows written by the plain manifest reader (every version up to 1.0.24
 * did this on launch) do not, so both forms are reduced to one before they are compared.
 */
export function normalizeExtensionPermissionDeclaration(
  declaration: ExtensionPermissionDeclaration,
): NormalizedPermissionDeclaration {
  const optionalPermissions = declaration.optionalPermissions ?? [];
  return {
    permissions: unique(declaration.permissions.filter((value) => !isChromeMatchPattern(value))),
    hostPermissions: unique([
      ...declaration.hostPermissions,
      ...declaration.permissions.filter(isChromeMatchPattern),
    ]),
    optionalPermissions: unique(optionalPermissions.filter((value) => !isChromeMatchPattern(value))),
    optionalHostPermissions: unique([
      ...(declaration.optionalHostPermissions ?? []),
      ...optionalPermissions.filter(isChromeMatchPattern),
    ]),
  };
}

export function sameExtensionPermissionDeclaration(
  left: ExtensionPermissionDeclaration,
  right: ExtensionPermissionDeclaration,
): boolean {
  const a = normalizeExtensionPermissionDeclaration(left);
  const b = normalizeExtensionPermissionDeclaration(right);
  return (Object.keys(a) as Array<keyof NormalizedPermissionDeclaration>).every((field) => {
    const expected = new Set(b[field]);
    return a[field].length === expected.size && a[field].every((value) => expected.has(value));
  });
}

/** Removes a valid port (`:3000` or `:*`); anything else is left in place for the host check to refuse. */
function stripMatchPatternPort(authority: string): string {
  const match = /^(.+):(\*|\d{1,5})$/.exec(authority);
  if (!match) return authority;
  const [, host, port] = match;
  if (host.startsWith("[") ? !host.endsWith("]") : host.includes(":")) return authority;
  return port === "*" || Number(port) <= 65_535 ? host : authority;
}

function isValidMatchPatternPath(value: string): boolean {
  return value.startsWith("/")
    && !value.includes("\\")
    && !value.includes("#")
    && !/[\u0000-\u0020\u007f]/.test(value);
}

function isValidMatchPatternHost(value: string): boolean {
  if (!value || value.endsWith(".") || value.includes("@") || value.includes("%")) return false;
  if (value === "*") return true;
  if (value.startsWith("[")) {
    return value.endsWith("]") && isIP(value.slice(1, -1)) === 6;
  }
  if (value.includes(":")) return false;
  const wildcard = value.startsWith("*.");
  const hostname = wildcard ? value.slice(2) : value;
  if (!hostname || hostname.includes("*")) return false;
  if (/^[0-9.]+$/.test(hostname)) return !wildcard && isIP(hostname) === 4;
  if (hostname.length > 253) return false;
  return hostname.split(".").every((label) => (
    label.length >= 1
    && label.length <= 63
    && /^[A-Za-z0-9-]+$/.test(label)
    && !label.startsWith("-")
    && !label.endsWith("-")
  ));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
