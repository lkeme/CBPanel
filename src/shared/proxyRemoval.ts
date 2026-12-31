import type { ProxySettings } from "./profile";

/**
 * Why an environment that used a library proxy has none left. Without it, "the proxy was taken away"
 * and "the user chose a direct connection" would be the same stored value, and the next launch would
 * reach every site from this machine's own address.
 *
 * It lives on the profile's proxy settings, with `enabled` still true, so it travels wherever the
 * settings do: restart, clone, export, package, share string and backup.
 */
export interface ProxyRemoval {
  proxyName: string;
  /** The subscription whose refresh dropped the node; "" when the user removed it by hand. */
  subscriptionName: string;
  removedAt: string;
  /** The proxy is still in the library: it was disabled while the environment was in the trash. */
  disabled?: true;
}

export const PROXY_REMOVED_CODE = "PROXY_REMOVED";

export function normalizeProxyRemoval(value: unknown): ProxyRemoval | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const removal = value as Partial<Record<keyof ProxyRemoval, unknown>>;
  const text = (item: unknown): string => (typeof item === "string" ? item.trim() : "");
  return {
    proxyName: text(removal.proxyName),
    subscriptionName: text(removal.subscriptionName),
    removedAt: text(removal.removedAt),
    ...(removal.disabled === true ? { disabled: true } : {}),
  };
}

/**
 * The removal that still blocks this environment. Turning the proxy off is the explicit choice of a
 * direct connection and any other endpoint is a new proxy, so either one ends it.
 */
export function pendingProxyRemoval(
  proxy: Pick<ProxySettings, "enabled" | "raw" | "host" | "port" | "shareLink" | "removed">,
): ProxyRemoval | undefined {
  if (!proxy.enabled || !proxy.removed) return undefined;
  const replaced = Boolean(proxy.raw.trim() || proxy.shareLink.trim() || (proxy.host.trim() && proxy.port.trim()));
  return replaced ? undefined : proxy.removed;
}

/** The dictionary entries that explain a removal, chosen by what took the proxy away. */
export function proxyRemovalText(removal: ProxyRemoval): {
  key: "proxy.removed.bySubscription" | "proxy.removed.byUser" | "proxy.removed.disabled";
  params: { proxy: string; subscription: string };
} {
  return {
    key: removal.disabled ? "proxy.removed.disabled" : removal.subscriptionName ? "proxy.removed.bySubscription" : "proxy.removed.byUser",
    params: { proxy: removal.proxyName || "-", subscription: removal.subscriptionName },
  };
}

export function proxyRemovedError(removal: ProxyRemoval): Error {
  const name = removal.proxyName || "-";
  return Object.assign(
    new Error(
      (removal.disabled
        ? `该环境的代理「${name}」在环境位于回收站期间已停用`
        : removal.subscriptionName
          ? `该环境的代理「${name}」已被订阅「${removal.subscriptionName}」移除`
          : `该环境的代理「${name}」已从代理库移除`)
      + "，已阻止启动。请为该环境选择其他代理，或关闭代理以明确使用直连。",
    ),
    {
      status: 409,
      code: PROXY_REMOVED_CODE,
      params: { proxy: name, subscription: removal.subscriptionName, ...(removal.disabled ? { disabled: true } : {}) },
    },
  );
}

export function assertProxyNotRemoved(proxy: Parameters<typeof pendingProxyRemoval>[0]): void {
  const removal = pendingProxyRemoval(proxy);
  if (removal) throw proxyRemovedError(removal);
}
