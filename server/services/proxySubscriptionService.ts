import type {
  ProxyEntity,
  ProxyImportResult,
  ProxySubscriptionEntity,
  ProxySubscriptionRefreshResult,
} from "../../src/shared/entities";
import { clashYamlToShareLinks } from "../../src/shared/clash";
import type { ProxySubscriptionPlan, ProxySubscriptionPlanResult } from "../storage/types";
import {
  type SubscriptionTextKind,
  classifySubscriptionText,
  decodeBase64Content,
  maskXrayShareLink,
  parseXrayShareLink,
  proxyNodeIdentity,
  type XrayUnsupportedReason,
  xrayUnsupportedMessage,
  xrayUnsupportedReason,
} from "../../src/shared/xray";

/**
 * Remembered subscriptions and the imports that feed the proxy library.
 *
 * A subscription's members are the proxies whose `subscriptionId` names it. A refresh re-reads the
 * address and makes the members match what it lists now: nodes that appeared are created, nodes
 * that vanished are deleted, nodes still listed are kept (renamed if only their remark changed).
 * Two rules protect the user's own work:
 *   - matching connection identities keep their IDs and bindings. A removed or replaced identity is
 *     deleted even if a new node has the same display name, and an environment bound to it is blocked
 *     from launching rather than switched to a direct connection;
 *   - a standalone proxy is never touched: a node that already exists outside the subscription is
 *     skipped rather than duplicated or adopted (the one exception is an entry the plain import of
 *     the same address created earlier, which a newly remembered subscription takes over).
 */

export interface ProxySubscriptionRepository {
  listProxies(options?: { includeSecrets?: boolean }): Promise<ProxyEntity[]>;
  createProxy(input: Partial<ProxyEntity>): Promise<ProxyEntity>;
  listProxyUsage(): Promise<Map<string, { environmentIds: string[]; chainedProxyIds: string[] }>>;
  listProxySubscriptions(options?: { includeSecrets?: boolean }): Promise<ProxySubscriptionEntity[]>;
  getProxySubscription(id: string, options?: { includeSecrets?: boolean }): Promise<ProxySubscriptionEntity | undefined>;
  createProxySubscription(input: Partial<ProxySubscriptionEntity>): Promise<ProxySubscriptionEntity>;
  updateProxySubscription(id: string, patch: Partial<ProxySubscriptionEntity>): Promise<ProxySubscriptionEntity>;
  saveProxySubscriptionRefresh(id: string, result: ProxySubscriptionRefreshResult): Promise<ProxySubscriptionEntity>;
  applyProxySubscriptionPlan(id: string, plan: ProxySubscriptionPlan): Promise<ProxySubscriptionPlanResult>;
  deleteProxySubscription(id: string, options: { proxies: "keep" | "delete" }): Promise<{ detached: string[]; deleted: string[] }>;
}

export interface ProxySubscriptionRememberInput {
  name?: string;
  autoRefresh?: boolean;
  refreshIntervalHours?: number;
  excludeKeywords?: string;
  notes?: string;
}

export interface ProxySubscriptionRefreshOutcome {
  subscription: ProxySubscriptionEntity;
  result: ProxySubscriptionRefreshResult;
}

// Enough failures to see the pattern, not enough to bury the summary.
export const PROXY_IMPORT_FAILURE_LIMIT = 20;
const SUBSCRIPTION_FETCH_TIMEOUT_MS = 20_000;
const SUBSCRIPTION_READ_ATTEMPTS = 3;
const SUBSCRIPTION_BODY_LIMIT = 4 * 1024 * 1024;
const SCHEDULER_INTERVAL_MS = 5 * 60_000;
const SCHEDULER_INITIAL_DELAY_MS = 20_000;

type ParsedNode = {
  link: string;
  key: string;
  input: Partial<ProxyEntity>;
  unsupported?: XrayUnsupportedReason;
  insecureIgnored?: boolean;
};

/** Everything one pass over a body did, before it is shaped into an import or a refresh result. */
type ApplyOutcome = {
  imported: ProxyEntity[];
  memberOrder: string[];
  failures: ProxyImportResult["failed"];
  /** Listed nodes the engine cannot run. Not stored, but understood: they say nothing about the rest of the feed. */
  unsupported: ProxyImportResult["failed"];
  kept: number;
  removed: number;
  detached: number;
  skipped: number;
  filtered: number;
  adopted: number;
  /** Stored nodes that ask for a skipped certificate verification they will not get. */
  insecureIgnored: number;
  total: number;
  /** Incomplete feeds cannot establish which members have gone away. */
  removalSkipped: boolean;
};

/** One body after format detection and per-node parsing; the unit a subscription validates first. */
type ParsedBody = {
  nodes: ParsedNode[];
  failures: ApplyOutcome["failures"];
  total: number;
};

function exclusionKeywords(value = ""): string[] {
  const keywords = value.toLowerCase().split(/[,|]/);
  return [...new Set(keywords.map((keyword) => keyword.trim()).filter(Boolean))];
}

export class ProxySubscriptionService {
  private readonly repository: ProxySubscriptionRepository;
  private readonly fetchBody: (url: string) => Promise<string>;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly engineInstalled: () => Promise<boolean>;
  private timer: NodeJS.Timeout | undefined;
  private schedulerRun: Promise<void> | undefined;
  /** One refresh per subscription at a time; a manual click during the scheduler's pass joins it. */
  private readonly inFlight = new Map<string, Promise<ProxySubscriptionRefreshOutcome>>();

  constructor(options: {
    repository: ProxySubscriptionRepository;
    fetchBody?: (url: string) => Promise<string>;
    now?: () => Date;
    log?: (message: string) => void;
    /** Whether an entry that needs the Xray engine could run; without it a native proxy stays native. */
    engineInstalled?: () => Promise<boolean>;
  }) {
    this.repository = options.repository;
    this.fetchBody = options.fetchBody ?? fetchSubscriptionBody;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((message) => console.warn(message));
    this.engineInstalled = options.engineInstalled ?? (async () => false);
  }

  /** Pasted share links, a base64 node list or a Clash/mihomo YAML, as standalone library entries. */
  async importLinks(text: string, options: { sourceUrl?: string } = {}): Promise<ProxyImportResult> {
    const parsed = this.parseBody(text, { sourceUrl: options.sourceUrl });
    const outcome = await this.applyParsedBody(parsed, { sourceUrl: options.sourceUrl });
    return importResultFrom(outcome, options.sourceUrl);
  }

  /**
   * Fetch an address and import what it lists. With `remember`, the address becomes a subscription
   * (or refreshes the one already remembered for it) and the imported nodes are its members. The
   * body is parsed before anything is stored, so a bad address or format leaves no subscription.
   */
  async importSubscription(url: string, options: { remember?: ProxySubscriptionRememberInput } = {}): Promise<ProxyImportResult> {
    const address = validateSubscriptionUrl(url);
    const body = await this.fetchBody(address);
    const parsed = this.parseBody(body, { sourceUrl: address });
    if (!options.remember) {
      const outcome = await this.applyParsedBody(parsed, { sourceUrl: address });
      return importResultFrom(outcome, address);
    }

    let subscription = (await this.repository.listProxySubscriptions({ includeSecrets: true })).find((item) => item.url === address);
    if (!subscription) {
      assertUsableNodes(parsed);
      subscription = await this.repository.createProxySubscription({ ...options.remember, url: address });
    }
    const outcome = await this.applyParsedBody(parsed, { sourceUrl: address, subscription });
    await this.repository.saveProxySubscriptionRefresh(subscription.id, refreshResultFrom(outcome, this.now()));
    const result = importResultFrom(outcome, address);
    result.subscription = await this.repository.getProxySubscription(subscription.id) ?? subscription;
    return result;
  }

  /** Remember an address and read it once; nothing is stored when the address or its body is unusable. */
  async createSubscription(input: Partial<ProxySubscriptionEntity>): Promise<ProxySubscriptionRefreshOutcome> {
    const address = validateSubscriptionUrl(typeof input.url === "string" ? input.url : "");
    const body = await this.fetchBody(address);
    const parsed = this.parseBody(body, { sourceUrl: address });
    assertUsableNodes(parsed);
    const subscription = await this.repository.createProxySubscription({ ...input, url: address });
    const outcome = await this.applyParsedBody(parsed, { sourceUrl: address, subscription });
    const result = refreshResultFrom(outcome, this.now());
    await this.repository.saveProxySubscriptionRefresh(subscription.id, result);
    return { subscription: await this.repository.getProxySubscription(subscription.id) ?? subscription, result };
  }

  async refresh(id: string): Promise<ProxySubscriptionRefreshOutcome> {
    const running = this.inFlight.get(id);
    if (running) return running;
    const run = this.refreshNow(id).finally(() => {
      this.inFlight.delete(id);
    });
    this.inFlight.set(id, run);
    return run;
  }

  /** Every enabled subscription, or with `onlyDue` just those whose interval has elapsed. Failures are reported, not thrown. */
  async refreshAll(options: { onlyDue?: boolean } = {}): Promise<Array<{ id: string; name: string; result: ProxySubscriptionRefreshResult }>> {
    const now = this.now();
    const subscriptions = (await this.repository.listProxySubscriptions()).filter((subscription) =>
      subscription.status !== "disabled" && (!options.onlyDue || (subscription.autoRefresh && isRefreshDue(subscription, now))),
    );
    const results: Array<{ id: string; name: string; result: ProxySubscriptionRefreshResult }> = [];
    for (const subscription of subscriptions) {
      try {
        const outcome = await this.refresh(subscription.id);
        results.push({ id: subscription.id, name: subscription.name, result: outcome.result });
      } catch (error) {
        results.push({
          id: subscription.id,
          name: subscription.name,
          result: { ...emptyRefreshResult(this.now()), ok: false, error: (error as Error).message },
        });
      }
    }
    return results;
  }

  /** Periodically refreshes the subscriptions that asked for it; the timer never keeps the process alive. */
  startScheduler(options: { intervalMs?: number; initialDelayMs?: number } = {}): void {
    if (this.timer) return;
    const intervalMs = options.intervalMs ?? SCHEDULER_INTERVAL_MS;
    const tick = () => {
      this.schedulerRun ??= this.refreshAll({ onlyDue: true })
        .then((results) => {
          for (const entry of results) {
            if (!entry.result.ok) this.log(`订阅「${entry.name}」自动刷新失败：${entry.result.error ?? "unknown error"}`);
          }
        })
        .catch((error) => this.log(`订阅自动刷新失败：${(error as Error).message}`))
        .finally(() => {
          this.schedulerRun = undefined;
          if (this.timer) {
            this.timer = setTimeout(tick, intervalMs);
            this.timer.unref();
          }
        });
    };
    this.timer = setTimeout(tick, options.initialDelayMs ?? SCHEDULER_INITIAL_DELAY_MS);
    this.timer.unref();
  }

  stopScheduler(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async refreshNow(id: string): Promise<ProxySubscriptionRefreshOutcome> {
    let subscription: ProxySubscriptionEntity;
    let body: string;
    try {
      ({ subscription, body } = await this.downloadSubscription(id));
    } catch (error) {
      const result: ProxySubscriptionRefreshResult = { ...emptyRefreshResult(this.now()), ok: false, error: (error as Error).message };
      await this.repository.saveProxySubscriptionRefresh(id, result);
      throw error;
    }
    let outcome: ApplyOutcome;
    try {
      outcome = await this.applySubscriptionBody(subscription, body, { saveOutcome: false });
    } catch (error) {
      const result: ProxySubscriptionRefreshResult = { ...emptyRefreshResult(this.now()), ok: false, error: (error as Error).message };
      await this.repository.saveProxySubscriptionRefresh(id, result);
      throw error;
    }
    const result = refreshResultFrom(outcome, this.now());
    const saved = await this.repository.saveProxySubscriptionRefresh(id, result);
    return { subscription: saved, result };
  }

  /**
   * The subscription and what its address lists. A download can take long enough for the user to edit
   * or delete the subscription, so it is read again afterwards: the current keywords apply, a new
   * address is downloaded instead, and a deleted subscription has nothing left to update.
   */
  private async downloadSubscription(id: string): Promise<{ subscription: ProxySubscriptionEntity; body: string }> {
    let subscription = await this.readSubscription(id);
    for (let attempt = 1; ; attempt += 1) {
      const { url } = subscription;
      const download = await this.fetchBody(url).then((body) => ({ body }), (error: unknown) => ({ error }));
      subscription = await this.readSubscription(id);
      if (subscription.url !== url && attempt < SUBSCRIPTION_READ_ATTEMPTS) continue;
      if ("error" in download) throw download.error;
      return { subscription, body: download.body };
    }
  }

  private async readSubscription(id: string): Promise<ProxySubscriptionEntity> {
    const subscription = await this.repository.getProxySubscription(id, { includeSecrets: true });
    if (!subscription) throw Object.assign(new Error("订阅不存在"), { status: 404 });
    return subscription;
  }

  private async applySubscriptionBody(
    subscription: ProxySubscriptionEntity,
    body: string,
    options: { saveOutcome?: boolean } = {},
  ): Promise<ApplyOutcome> {
    let outcome: ApplyOutcome;
    try {
      const parsed = this.parseBody(body, { sourceUrl: subscription.url });
      outcome = await this.applyParsedBody(parsed, { sourceUrl: subscription.url, subscription });
    } catch (error) {
      if (options.saveOutcome !== false) {
        await this.repository.saveProxySubscriptionRefresh(subscription.id, {
          ...emptyRefreshResult(this.now()),
          ok: false,
          error: (error as Error).message,
        });
      }
      throw error;
    }
    if (options.saveOutcome !== false) {
      await this.repository.saveProxySubscriptionRefresh(subscription.id, refreshResultFrom(outcome, this.now()));
    }
    return outcome;
  }

  /**
   * A body's format and every one of its nodes, decoded before anything is stored. Share links and
   * Clash/mihomo YAML both end up as links, so there is one parser and one validation path.
   */
  private parseBody(text: string, options: { sourceUrl?: string } = {}): ParsedBody {
    const classification = classifySubscriptionText(text);
    let links: string[];
    let sourceFailures: ApplyOutcome["failures"] = [];
    let total: number;
    if (classification.kind === "links") {
      links = classification.links;
      total = links.length;
    } else if (classification.kind === "clash-yaml") {
      const conversion = clashYamlToShareLinks(classification.decodedFromBase64 ? decodeBase64Content(text) : text);
      if (conversion.total === 0 && conversion.providerCount > 0) {
        throw Object.assign(
          new Error("该订阅只包含 proxy-providers（远程节点集合），没有 proxies 节点。请在客户端中展开订阅后导出，或改用节点列表格式的订阅地址。"),
          { status: 400, code: "PROXY_IMPORT_PROVIDERS_ONLY", params: { providers: conversion.providerCount } },
        );
      }
      links = conversion.links;
      sourceFailures = conversion.failures;
      total = conversion.total || links.length;
    } else {
      throw subscriptionFormatError(classification.kind);
    }

    const failures: ApplyOutcome["failures"] = [...sourceFailures];
    const nodes: ParsedNode[] = [];
    for (const link of links) {
      try {
        const { input, unsupported, insecureIgnored } = proxyInputFromShareLink(link, options.sourceUrl);
        nodes.push({ link, key: proxyNodeIdentity(inputIdentity(input)), input, unsupported, insecureIgnored });
      } catch (error) {
        failures.push({ link: describeUnusableLine(link), error: (error as Error).message });
      }
    }
    const parsed = { nodes, failures, total };
    if (nodes.length === 0) assertUsableNodes(parsed);
    return parsed;
  }

  /**
   * One pass over a parsed body. Without a subscription every parsable node that is new becomes a
   * standalone proxy. With one, the pass is a reconciliation of that subscription's members against
   * the body — except that a body with unusable lines removes nothing: it cannot prove a node is gone.
   */
  private async applyParsedBody(parsed: ParsedBody, options: { sourceUrl?: string; subscription?: ProxySubscriptionEntity }): Promise<ApplyOutcome> {
    const { failures, total } = parsed;
    const keywords = exclusionKeywords(options.subscription?.excludeKeywords);
    // Filter before deduplication: a notice and a real node can share an endpoint.
    const nodes = keywords.length === 0 ? parsed.nodes : parsed.nodes.filter(({ input }) => {
      const name = (input.name ?? "").toLowerCase();
      return !keywords.some((keyword) => name.includes(keyword));
    });
    const filtered = parsed.nodes.length - nodes.length;
    const outcome: ApplyOutcome = {
      imported: [], memberOrder: [], failures, unsupported: [], kept: 0, removed: 0, detached: 0, skipped: 0,
      filtered, adopted: 0, insecureIgnored: 0, total, removalSkipped: false,
    };
    const subscriptionId = options.subscription?.id ?? "";
    const all = await this.repository.listProxies({ includeSecrets: true });
    const usage = subscriptionId
      ? await this.repository.listProxyUsage()
      : new Map<string, { environmentIds: string[]; chainedProxyIds: string[] }>();

    const members = subscriptionId ? all.filter((proxy) => proxy.subscriptionId === subscriptionId) : [];
    const activeMemberIds = new Set(members.map((member) => member.id));
    const memberByKey = new Map(members.map((member) => [proxyNodeIdentity(member), member]));
    const listedKeys = new Set(nodes.map((node) => node.key));
    const relinked = members.length ? looselyMatchedMembers(members, nodes, listedKeys) : new Map<string, ProxyEntity>();
    const othersByKey = new Map<string, ProxyEntity>();
    for (const proxy of all) {
      if (activeMemberIds.has(proxy.id)) continue;
      const key = proxyNodeIdentity(proxy);
      if (!othersByKey.has(key)) othersByKey.set(key, proxy);
    }
    // A feed of nothing but nodes the engine cannot run is still a usable reading while it lists members:
    // v1.0.24 stored such nodes, and the feed has to be able to drop them.
    if (!parsed.nodes.some(({ key }) => memberByKey.has(key) || relinked.has(key))) assertUsableNodes(parsed);
    const engineInstalled = relinked.size > 0 && await this.engineInstalled();
    const sourceNotes = options.sourceUrl ? [subscriptionNote(options.sourceUrl), `订阅：${options.sourceUrl}`] : [];

    const seen = new Set<string>();
    const plan: ProxySubscriptionPlan = { url: options.subscription?.url ?? "", creates: [], updates: [], removals: [] };
    const createdNodes: ParsedNode[] = [];
    // The ids of new members are only known once they are stored, so their place in the feed is kept.
    const order: Array<string | ParsedNode> = [];
    for (const node of nodes) {
      if (seen.has(node.key)) continue;
      seen.add(node.key);
      const member = memberByKey.get(node.key) ?? relinked.get(node.key);
      if (member) {
        seen.add(proxyNodeIdentity(member));
        outcome.kept += 1;
        order.push(member.id);
        if (node.insecureIgnored) outcome.insecureIgnored += 1;
        const patch = keptMemberPatch(member, node, engineInstalled);
        if (patch) plan.updates.push({ id: member.id, patch });
        continue;
      }
      const other = othersByKey.get(node.key);
      if (other) {
        // The plain import of this very address created it earlier: a subscription remembered now
        // takes it over, unless the user has since bound it somewhere.
        const adoptable = Boolean(subscriptionId)
          && !other.subscriptionId
          && !usage.has(other.id)
          && sourceNotes.includes(other.notes);
        if (adoptable) {
          plan.updates.push({ id: other.id, patch: { subscriptionId, notes: "" } });
          order.push(other.id);
          outcome.adopted += 1;
          if (node.insecureIgnored) outcome.insecureIgnored += 1;
        } else {
          outcome.skipped += 1;
        }
        continue;
      }
      if (node.unsupported) {
        outcome.unsupported.push(unsupportedNodeFailure(node));
        continue;
      }
      createdNodes.push(node);
      order.push(node);
      plan.creates.push(subscriptionId ? { ...node.input, notes: "" } : node.input);
    }
    if (subscriptionId && failures.length === 0) {
      plan.removals = members.filter((member) => !seen.has(proxyNodeIdentity(member))).map((member) => member.id);
    }

    let created: ProxySubscriptionPlanResult["created"];
    if (subscriptionId) {
      const applied = await this.repository.applyProxySubscriptionPlan(subscriptionId, plan);
      created = applied.created;
      outcome.removed = applied.removed;
      outcome.detached = applied.detached;
    } else {
      created = [];
      for (const input of plan.creates) created.push(await this.repository.createProxy(input).catch((error: Error) => error));
    }
    const createdIds = new Map<ParsedNode, string>();
    created.forEach((result, index) => {
      const node = createdNodes[index];
      if (result instanceof Error) {
        failures.push({ link: describeUnusableLine(node.link), error: result.message });
        return;
      }
      outcome.imported.push(result);
      if (node.insecureIgnored) outcome.insecureIgnored += 1;
      createdIds.set(node, result.id);
    });
    if (subscriptionId) {
      outcome.memberOrder = order.flatMap((entry) => (typeof entry === "string" ? entry : createdIds.get(entry)) ?? []);
    }

    // A partial feed cannot prove a member is gone. A clean feed whose nodes all matched
    // the user's exclusions is a valid empty result and follows the normal removal path.
    if (failures.length > 0 && subscriptionId) {
      // Only worth saying when a member could have been removed; a first import has none.
      outcome.removalSkipped = members.length > 0;
      // Keep unlisted members after the parsed nodes, in their previous relative order.
      for (const id of outcome.memberOrder) activeMemberIds.delete(id);
      for (const id of options.subscription?.lastRefresh?.memberOrder ?? []) {
        if (activeMemberIds.delete(id)) outcome.memberOrder.push(id);
      }
    }
    return outcome;
  }
}

/** One fact about a body without a usable node, not hundreds of facts about its lines. */
function assertUsableNodes({ nodes, failures, total }: ParsedBody): void {
  if (nodes.some((node) => !node.unsupported)) return;
  const sample = nodes[0] ? unsupportedNodeFailure(nodes[0]) : failures[0];
  throw Object.assign(
    new Error(
      `共 ${total} 个节点，没有任何一个可用${sample ? `（例如 ${sample.link}：${sample.error}）` : ""}。`
      + "支持 vmess://、vless://、trojan://、ss://、hysteria2://、socks://、http:// 分享链接、base64 节点列表，以及 Clash/mihomo YAML。",
    ),
    {
      status: 400,
      code: "PROXY_IMPORT_UNRECOGNIZED",
      params: { total, ...(sample ? { sample: sample.link, sampleError: sample.error } : {}) },
    },
  );
}

/**
 * A member whose remark changed keeps its identity but follows the new name, unless the user renamed it.
 * A member that runs is never turned into one that cannot: not into a removed transport, and a native
 * https proxy whose feed now pins the certificate only becomes an xray node when there is an engine.
 */
function keptMemberPatch(member: ProxyEntity, node: ParsedNode, engineInstalled: boolean): Partial<ProxyEntity> | undefined {
  const { scheme = "http", host, port, username, password } = node.input;
  if (member.scheme !== "xray") {
    return scheme === "xray" && engineInstalled ? { scheme, shareLink: node.link } : undefined;
  }
  if (member.shareLink === node.link) return undefined;
  if (node.unsupported && !xrayUnsupportedReason(member)) return undefined;
  const previousRemark = member.xrayNode?.remark ?? "";
  const nextName = typeof node.input.name === "string" ? node.input.name : "";
  const patch: Partial<ProxyEntity> = scheme === "xray" ? { shareLink: node.link } : { scheme, host, port, username, password };
  if (nextName && (member.name === previousRemark || member.name === `${member.host}:${member.port}`)) patch.name = nextName;
  return patch;
}

/**
 * Members the feed still lists under a slightly different link (see `loose` in `xrayNodeIdentity`), by
 * the listed node's key. Replacing them would drop their environment bindings for no reason. Only an
 * unambiguous pair counts: one leftover member and one new node.
 */
function looselyMatchedMembers(members: ProxyEntity[], nodes: ParsedNode[], listedKeys: Set<string>): Map<string, ProxyEntity> {
  const memberKeys = new Set(members.map((member) => proxyNodeIdentity(member)));
  const matches = new Map<string, ProxyEntity>();
  const matched = new Set<ProxyEntity>();
  // The closer comparison goes first: two members can differ in nothing but what the second one overlooks.
  for (const loose of ["same-client", true] as const) {
    const leftovers = new Map<string, ProxyEntity | undefined>();
    for (const member of members) {
      if (matched.has(member) || listedKeys.has(proxyNodeIdentity(member))) continue;
      const key = proxyNodeIdentity(member, { loose });
      leftovers.set(key, leftovers.has(key) ? undefined : member);
    }
    const candidates = new Map<string, Set<string>>();
    for (const node of nodes) {
      if (matches.has(node.key) || memberKeys.has(node.key)) continue;
      const key = proxyNodeIdentity(inputIdentity(node.input), { loose });
      candidates.set(key, (candidates.get(key) ?? new Set()).add(node.key));
    }
    for (const [key, nodeKeys] of candidates) {
      const member = leftovers.get(key);
      if (!member || nodeKeys.size !== 1) continue;
      matches.set([...nodeKeys][0], member);
      matched.add(member);
    }
  }
  return matches;
}

function unsupportedNodeFailure(node: ParsedNode): ProxyImportResult["failed"][number] {
  const unsupported = node.unsupported!;
  return { link: describeUnusableLine(node.link), error: xrayUnsupportedMessage(unsupported), unsupported };
}

export function isRefreshDue(subscription: Pick<ProxySubscriptionEntity, "lastRefresh" | "refreshIntervalHours">, now: Date): boolean {
  const last = subscription.lastRefresh ? Date.parse(subscription.lastRefresh.checkedAt) : Number.NaN;
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= subscription.refreshIntervalHours * 60 * 60_000;
}

function emptyRefreshResult(now: Date): ProxySubscriptionRefreshResult {
  return { checkedAt: now.toISOString(), ok: true, added: 0, kept: 0, removed: 0, detached: 0, skipped: 0, filtered: 0, failed: 0, total: 0 };
}

function refreshResultFrom(outcome: ApplyOutcome, now: Date): ProxySubscriptionRefreshResult {
  return {
    checkedAt: now.toISOString(),
    ok: true,
    memberOrder: outcome.memberOrder,
    added: outcome.imported.length + outcome.adopted,
    kept: outcome.kept,
    removed: outcome.removed,
    detached: outcome.detached,
    skipped: outcome.skipped,
    filtered: outcome.filtered,
    failed: outcome.failures.length + outcome.unsupported.length,
    total: outcome.total,
    ...(outcome.insecureIgnored > 0 ? { insecureIgnored: outcome.insecureIgnored } : {}),
    ...(outcome.removalSkipped ? { removalSkipped: true } : {}),
  };
}

function importResultFrom(outcome: ApplyOutcome, sourceUrl: string | undefined): ProxyImportResult {
  const failed = [...outcome.unsupported, ...outcome.failures];
  return {
    imported: outcome.imported,
    failed: failed.slice(0, PROXY_IMPORT_FAILURE_LIMIT),
    failedTotal: failed.length,
    skipped: outcome.skipped,
    filtered: outcome.filtered,
    kept: outcome.kept,
    removed: outcome.removed,
    detached: outcome.detached,
    ...(outcome.removalSkipped ? { removalSkipped: true } : {}),
    ...(outcome.adopted > 0 ? { adopted: outcome.adopted } : {}),
    ...(outcome.insecureIgnored > 0 ? { insecureIgnored: outcome.insecureIgnored } : {}),
    total: outcome.total,
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

function inputIdentity(input: Partial<ProxyEntity>): Parameters<typeof proxyNodeIdentity>[0] {
  return {
    scheme: input.scheme ?? "http",
    host: input.host ?? "",
    port: input.port ?? "",
    username: input.username,
    password: input.password,
    shareLink: input.shareLink,
  };
}

/** The note a plain import leaves: the address's host only, never its token. */
export function subscriptionNote(url: string): string {
  try {
    return `订阅：${new URL(url).host}`;
  } catch {
    return `订阅：${url}`;
  }
}

/**
 * A socks/http link is stored as the native proxy it is; every other protocol is an xray node, and so
 * is an https proxy with a pinned certificate, which the native fields have no place for.
 */
export function proxyInputFromShareLink(
  link: string,
  sourceUrl?: string,
): Pick<ParsedNode, "input" | "unsupported" | "insecureIgnored"> {
  const parsed = parseXrayShareLink(link);
  const { summary } = parsed;
  const name = summary.remark || `${summary.address}:${summary.port}`;
  const notes = sourceUrl ? subscriptionNote(sourceUrl) : "";
  const { unsupported, insecureIgnored } = summary;
  const pinned = Boolean(parsed.outbound.streamSettings?.tlsSettings?.pinnedPeerCertSha256);
  if (summary.protocol === "socks" || (summary.protocol === "http" && !pinned)) {
    const { address, port, user, pass } = parsed.outbound.settings;
    return {
      input: {
        name,
        scheme: summary.protocol === "socks" ? "socks5" : summary.security === "tls" ? "https" : "http",
        host: address,
        port: String(port),
        username: user ?? "",
        password: pass ?? "",
        notes,
      },
      unsupported,
      insecureIgnored,
    };
  }
  return { input: { name, scheme: "xray", shareLink: link, notes }, unsupported, insecureIgnored };
}

export function subscriptionFormatError(kind: Exclude<SubscriptionTextKind, "links" | "clash-yaml">): Error {
  switch (kind) {
    case "html":
      return Object.assign(
        new Error("订阅地址返回的是网页而不是节点列表：可能需要登录、token 已失效，或被网关/防火墙拦截。请先在浏览器中打开订阅地址确认。"),
        { status: 400, code: "PROXY_IMPORT_UNSUPPORTED_FORMAT", params: { format: "html" } },
      );
    case "json":
      return Object.assign(
        new Error("订阅内容是 JSON（例如 sing-box 配置），CBPanel 暂不支持；请改用 base64 / v2rayN 节点列表，或 Clash/mihomo YAML。"),
        { status: 400, code: "PROXY_IMPORT_UNSUPPORTED_FORMAT", params: { format: "json" } },
      );
    default:
      return Object.assign(
        new Error("没有可导入的节点；支持 vmess://、vless://、trojan://、ss://、hysteria2://、socks://、http:// 分享链接、base64 节点列表，以及 Clash/mihomo YAML。"),
        { status: 400, code: "PROXY_IMPORT_EMPTY", params: { format: "empty" } },
      );
  }
}

/** A line that never parsed may still hold a credential, so only its scheme and a short prefix travel back. */
export function describeUnusableLine(line: string): string {
  const masked = maskXrayShareLink(line);
  if (masked !== "****") return masked;
  const scheme = line.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1];
  if (scheme) return `${scheme}://…`;
  return line.length > 24 ? `${line.slice(0, 24)}…` : line;
}

export function validateSubscriptionUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw Object.assign(new Error("订阅地址无效。"), { status: 400, code: "PROXY_SUBSCRIPTION_URL_INVALID" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(new Error("订阅地址必须是 http:// 或 https://。"), { status: 400, code: "PROXY_SUBSCRIPTION_URL_INVALID" });
  }
  // The address is kept as typed: a token may not survive WHATWG re-serialisation unchanged.
  return url.trim();
}

/** What went wrong before an HTTP answer arrived; the panel localizes these reasons. */
export type ProxySubscriptionFetchReason = "dns" | "refused" | "reset" | "timeout" | "tls" | "network" | "http-status" | "body";

const FETCH_REASON_TEXT: Record<Exclude<ProxySubscriptionFetchReason, "http-status">, string> = {
  dns: "域名解析失败",
  refused: "连接被拒绝",
  reset: "连接被重置",
  timeout: `请求超时（${SUBSCRIPTION_FETCH_TIMEOUT_MS / 1000} 秒）`,
  tls: "TLS 证书校验失败",
  network: "网络请求失败",
  body: "响应内容读取失败",
};

type FetchFailure = { reason: Exclude<ProxySubscriptionFetchReason, "http-status">; detail?: string };

function fetchFailureDetail(error: unknown): FetchFailure {
  const cause = (error as { cause?: unknown } | null)?.cause;
  // Node wraps the real reason one level down, and a dual-stack dial can wrap it in an
  // AggregateError whose members carry the codes.
  const nested = cause as { code?: unknown; message?: unknown; errors?: unknown } | undefined;
  const members = Array.isArray(nested?.errors) ? (nested.errors as Array<{ code?: unknown }>) : [];
  const code = String(nested?.code ?? members.find((member) => member?.code)?.code ?? "") || undefined;
  // The OS message when it has no code: "bad port", "other side closed", a certificate complaint.
  const message = typeof nested?.message === "string" ? nested.message.split(/\r?\n/)[0]?.trim().slice(0, 120) ?? "" : "";
  const detail = code ?? (message && message !== "fetch failed" ? message : undefined);
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT") {
    return { reason: "timeout", detail };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { reason: "dns", detail };
  if (code === "ECONNREFUSED") return { reason: "refused", detail };
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return { reason: "reset", detail };
  if (code?.startsWith("CERT_") || code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "SELF_SIGNED_CERT_IN_CHAIN"
    || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return { reason: "tls", detail };
  }
  return { reason: "network", detail };
}

function subscriptionHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export async function fetchSubscriptionBody(url: string): Promise<string> {
  const address = validateSubscriptionUrl(url);
  const host = subscriptionHost(address);
  let response: Response;
  try {
    response = await fetch(address, {
      headers: { "user-agent": "CBPanel/0.1 (subscription)", accept: "text/plain,*/*" },
      signal: AbortSignal.timeout(SUBSCRIPTION_FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    const { reason, detail } = fetchFailureDetail(error);
    // The provider's URL usually carries a token, so only the host and the OS-level reason travel.
    throw Object.assign(
      new Error(`订阅下载失败：${FETCH_REASON_TEXT[reason]}（${host}${detail ? `，${detail}` : ""}）`),
      { status: 502, code: "PROXY_SUBSCRIPTION_FETCH_FAILED", params: { reason, host, ...(detail ? { detail } : {}) } },
    );
  }
  if (!response.ok) {
    throw Object.assign(
      new Error(`订阅下载失败：HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}（${host}）`),
      { status: 502, code: "PROXY_SUBSCRIPTION_FETCH_FAILED", params: { reason: "http-status", status: response.status, host } },
    );
  }
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    const { detail } = fetchFailureDetail(error);
    throw Object.assign(
      new Error(`订阅下载失败：${FETCH_REASON_TEXT.body}（${host}${detail ? `，${detail}` : ""}）`),
      { status: 502, code: "PROXY_SUBSCRIPTION_FETCH_FAILED", params: { reason: "body", host, ...(detail ? { detail } : {}) } },
    );
  }
  if (body.length > SUBSCRIPTION_BODY_LIMIT) {
    throw Object.assign(
      new Error(`订阅内容超过 ${SUBSCRIPTION_BODY_LIMIT / (1024 * 1024)} MB，已拒绝。`),
      { status: 413, code: "PROXY_SUBSCRIPTION_TOO_LARGE", params: { limitMb: SUBSCRIPTION_BODY_LIMIT / (1024 * 1024) } },
    );
  }
  return body;
}
