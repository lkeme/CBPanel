import type { Locale } from "../../i18n";
import type { ProxyEntity, ProxySubscriptionEntity } from "../../shared/entities";
import type { ModuleStat } from "./registryStats";

export const PROXY_SORTS = [
  "source", "name-asc", "name-desc", "references-desc", "references-asc",
  "latency-asc", "latency-desc", "protocol-asc", "protocol-desc", "created-desc", "created-asc",
] as const;
export type ProxySort = typeof PROXY_SORTS[number];
export type ProxySortColumn = "name" | "protocol" | "latency" | "references";

export function nextProxySort(sort: ProxySort, column: ProxySortColumn): ProxySort {
  if (sort === `${column}-asc`) return `${column}-desc`;
  if (sort === `${column}-desc`) return `${column}-asc`;
  return column === "references" ? "references-desc" : `${column}-asc`;
}

export function proxyProtocolLabel(proxy?: ProxyEntity): string {
  if (proxy?.xrayNode) return proxy.xrayNode.protocol === "hysteria" ? "HY2" : proxy.xrayNode.protocol.toUpperCase();
  return proxy?.scheme.toUpperCase() ?? "-";
}

/** Apply ordering before search and paging. Probe timestamps never break ties. */
export function sortProxyRows(
  stats: ModuleStat[],
  proxies: Map<string, ProxyEntity>,
  subscriptions: ProxySubscriptionEntity[],
  sort: ProxySort,
  locale: Locale,
): ModuleStat[] {
  const names = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const sources = new Map<string, { index: number; positions: Map<string, number> }>();
  if (sort === "source") {
    subscriptions.forEach((subscription, index) => {
      const order = subscription.lastRefresh?.memberOrder;
      const positions = new Map<string, number>();
      if (Array.isArray(order)) order.forEach((id, position) => positions.set(id, position));
      sources.set(subscription.id, { index, positions });
    });
  }
  const direction = sort.endsWith("-desc") ? -1 : 1;
  return [...stats].sort((left, right) => {
    const a = proxies.get(left.id ?? "");
    const b = proxies.get(right.id ?? "");
    const created = (a?.createdAt ?? "").localeCompare(b?.createdAt ?? "");
    let order: number;
    switch (sort) {
      case "source": {
        const first = sources.get(a?.subscriptionId ?? "");
        const second = sources.get(b?.subscriptionId ?? "");
        const group = (first?.index ?? -1) - (second?.index ?? -1);
        if (group) return group;
        const positionA = first?.positions.get(left.id ?? "") ?? Number.MAX_SAFE_INTEGER;
        const positionB = second?.positions.get(right.id ?? "") ?? Number.MAX_SAFE_INTEGER;
        order = positionA - positionB || created;
        break;
      }
      case "name-asc":
      case "name-desc":
        order = names.compare(left.name, right.name);
        break;
      case "created-asc":
      case "created-desc":
        order = created;
        break;
      case "references-asc":
      case "references-desc":
        order = left.count - right.count;
        break;
      case "protocol-asc":
      case "protocol-desc":
        order = names.compare(proxyProtocolLabel(a), proxyProtocolLabel(b));
        break;
      case "latency-asc":
      case "latency-desc": {
        // Failed and unchecked nodes have no comparable latency, even in descending order.
        const msA = a?.lastCheck?.ok ? a.lastCheck.latencyMs : undefined;
        const msB = b?.lastCheck?.ok ? b.lastCheck.latencyMs : undefined;
        if (msA === undefined && msB !== undefined) return 1;
        if (msB === undefined && msA !== undefined) return -1;
        order = (msA ?? 0) - (msB ?? 0);
        break;
      }
    }
    return direction * order || names.compare(left.name, right.name) || created || (left.id ?? "").localeCompare(right.id ?? "");
  });
}
