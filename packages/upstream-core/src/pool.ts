/**
 * ApikeyPool — level 2 of the routing hierarchy (design.md §7.2,
 * implementation.md §3).
 *
 * One pool per upstream instance (provider + chain). It owns:
 *   - the list of apikeys (their buckets live in the shared BucketRegistry),
 *   - weighted-random key selection proportional to remaining credit (#26),
 *   - the internal attempt loop with a `tried` set (termination),
 *   - quota deduction per item, before the fetch, with no refund (§5.5),
 *   - key/provider health (§13),
 *   - classification of the provider response into the outcome taxonomy.
 *
 * The router never sees any of this: it gets one `UpstreamOutcome`.
 */

import type {
  CoreDeps,
  MisconfiguredState,
  UpstreamAdapter,
  UpstreamInstanceConfig,
} from "./adapter"
import { ApiKeyState, type BucketSpec } from "./bucket"
import { buildLayeredCostResolver, type CostResolver, type CostTable } from "./cost"
import type { CapabilityCap, CapabilityErrorMatcher } from "./capsig"
import { getText, postJson, type PostJsonOptions } from "./http"
import {
  canonicalMappingFailed,
  canonicalTransportUnsupported,
  coveredCanonicalMethods,
  invalidCanonicalParams,
  unservableParams,
  type HttpRequestDescriptor,
  type HttpRequestResult,
  type MethodTranslation,
} from "./namespace"
import {
  classifyBody,
  classifyResponse,
  classifyRest,
  verdictToEntry,
  type ItemVerdict,
} from "./result"
import type { AttemptCtx, Group, GroupItem } from "./types/group"
import type { Entry, UnsupportedItem, UpstreamOutcome } from "./types/outcome"

/** Weight floor so a ready-but-drained key still has a non-zero chance (§7.2). */
const WEIGHT_EPSILON = 1e-9
/** Distinct keys failing in a row before the whole provider is parked (§13). */
const DEFAULT_SICK_THRESHOLD = 3
/** Exponential provider cooldown bounds (§13). */
const SICK_BASE_MS = 1000
const SICK_CAP_MS = 60_000

export type PoolKey = {
  token: string
  label: string
  buckets: BucketSpec[]
}

/** Observability hooks. The concrete metrics live in `kiseki` (design.md §18). */
export type PoolObserver = {
  onKeyAttempt?(upstream: string, label: string, outcome: string): void
  onKeyFailover?(upstream: string): void
  onLatency?(upstream: string, latencyMs: number): void
  onCapabilityMismatch?(upstream: string, method: string, cap: CapabilityCap): void
}

export type ApikeyPoolOptions = {
  instance: string
  provider: string
  keys: readonly PoolKey[]
  /** Build the request URL for one token. */
  url(token: string): string
  /** Effective cost per method for THIS provider (override ?? global ?? 1). */
  costFor: CostResolver
  /** Provider signature hook layered over the generic table (§8.3). */
  matchCapability?: CapabilityErrorMatcher
  /** Providers billing per HTTP call instead of per item (§5.5 rule 2). */
  countsBatchAsOne?: boolean
  /** Provider quirks: extra headers per token. */
  headers?(token: string): Record<string, string>
  /** Per-instance timeout override; wins over the classifier value (§14). */
  timeoutMs?: number
  /**
   * Canonical-namespace table (`kiseki_*` → provider method). Absent = this
   * instance serves no canonical methods; the engine then behaves exactly as
   * before (namespace.ts).
   */
  translations?: readonly MethodTranslation[]
  deps: CoreDeps
  observer?: PoolObserver
  /** Test seam for weighted-random. Defaults to Math.random. */
  random?(): number
  /** Distinct-key failure threshold for provider-level sick. */
  sickThreshold?: number
}

/** Why one key did not serve the group; drives the next iteration. */
type RetryReason = "rate_limited" | "server_error" | "misconfigured"

/**
 * One item as it will actually go upstream: `method`/`params` are already the
 * provider's when a translation applies, while `item` stays the client-visible
 * one so classification, regrouping and the final `Entry` keep naming what the
 * client asked for.
 */
export type OutboundItem = {
  item: GroupItem
  /** Method actually sent (the upstream name when translated). */
  method: string
  /**
   * The JSON-RPC `params` as the provider wants them: whatever `mapRequest`
   * returned (object or array) for a translated item, the client's array
   * otherwise. JSON-RPC 2.0 allows both shapes.
   *
   * For an HTTP translation this stays the CLIENT's array: it is what
   * `mapResponse` receives back, and the request itself lives in `http`.
   */
  params: unknown
  /**
   * Present for an HTTP translation: the GET request `buildHttpRequest`
   * produced (relative path + query). Absent = send via the JSON-RPC batch.
   */
  http?: HttpRequestDescriptor
}

/** A group split into "what to send" and "what was answered locally". */
type PreparedGroup = {
  send: OutboundItem[]
  /** Canonical params that could not be mapped: domain errors, no fetch. */
  preAnswered: Entry[]
  /**
   * Canonical params that are valid but this upstream cannot represent:
   * regroup items, no fetch, no quota. Kept apart from `preAnswered` because
   * they are NOT final — the router hands them to another upstream.
   */
  unservable: UnsupportedItem[]
}

type KeyAttempt =
  | { stop: true; outcome: UpstreamOutcome }
  | { stop: false; reason: RetryReason }

type KeyRef = { state: ApiKeyState; label: string }

export class ApikeyPool {
  readonly instance: string
  readonly provider: string
  private readonly options: ApikeyPoolOptions
  private readonly keys: KeyRef[]
  private readonly random: () => number
  private readonly sickThreshold: number
  /** Canonical name → translation. Empty when the package serves none. */
  private readonly translations: ReadonlyMap<string, MethodTranslation>
  /** Consecutive key failures across distinct keys (design.md §13). */
  private crossKeyFailures = 0
  private sickUntilMs = 0
  private sickLevel = 0

  constructor(options: ApikeyPoolOptions) {
    this.options = options
    this.instance = options.instance
    this.provider = options.provider
    this.random = options.random ?? Math.random
    this.sickThreshold = options.sickThreshold ?? DEFAULT_SICK_THRESHOLD
    this.translations = new Map(
      (options.translations ?? []).map((translation) => [translation.canonical, translation]),
    )
    this.keys = options.keys.map((key) => ({
      label: key.label,
      state: options.deps.bucketRegistry.get(options.provider, key.token, key.buckets),
    }))
  }

  get keyCount(): number {
    return this.keys.length
  }

  /** Snapshot for metrics: label + live credits, never the token. */
  keySnapshots(): { label: string; credits: number[]; cooldownMs: number }[] {
    const nowMs = this.options.deps.now()
    return this.keys.map((key) => ({
      label: key.label,
      credits: key.state.credits(nowMs),
      cooldownMs: key.state.cooldownRemainingMs(nowMs),
    }))
  }

  /**
   * Σ headroom over usable apikeys (§6.2). A key in cooldown contributes 0: it
   * cannot serve, so it is not a "key-equivalent of free capacity".
   */
  weight(): number {
    const nowMs = this.options.deps.now()
    let total = 0
    for (const key of this.keys) {
      if (key.state.cooldownRemainingMs(nowMs) > 0) continue
      total += key.state.headroom(nowMs)
    }
    return total
  }

  /** Earliest moment any apikey could serve (cost floor 1), for Retry-After. */
  earliestReadyAt(): number {
    const nowMs = this.options.deps.now()
    let earliest = Number.POSITIVE_INFINITY
    for (const key of this.keys) {
      const readyAt = key.state.readyAtMs(1, nowMs)
      if (readyAt < earliest) earliest = readyAt
    }
    return earliest
  }

  isSick(): boolean {
    return this.options.deps.now() < this.sickUntilMs
  }

  sickUntil(): number {
    return this.sickUntilMs
  }

  /**
   * Configuration diagnosis derived from key state, never stored on the pool.
   *
   * The instance counts as misconfigured only when EVERY key is cooling down with
   * `cooldownReason === "misconfigured"`. A key that was never tried (out of
   * credit), or one cooling down for health or capacity, disqualifies the
   * diagnosis: those keys will recover, so `-32005` with a Retry-After is the
   * truthful answer, not `-32008`.
   *
   * Because `ApiKeyState` is identity-keyed, a chain instance sharing the same
   * key derives the same diagnosis from the same state — nothing is snapshotted
   * here, and a diagnosis formed on ethereum is visible on base.
   */
  misconfigured(): MisconfiguredState | undefined {
    if (this.keys.length === 0) return undefined
    const nowMs = this.options.deps.now()

    let untilMs = Number.POSITIVE_INFINITY
    let status: number | undefined
    for (const key of this.keys) {
      if (key.state.activeCooldownReason(nowMs) !== "misconfigured") return undefined
      const remaining = key.state.cooldownRemainingMs(nowMs)
      const keyUntilMs = nowMs + remaining
      if (keyUntilMs < untilMs) {
        untilMs = keyUntilMs
        // The status belongs to the key that recovers first: that is the key whose
        // next answer will re-derive the truth for the whole instance.
        status = key.state.misconfiguredHttpStatus(nowMs)
      }
    }

    return status === undefined ? { untilMs } : { untilMs, status }
  }

  /**
   * Cost of one item. A cost of 0 is legitimate — Alchemy bills 0 CU for
   * `eth_chainId`/`net_version`/… — so only a missing or unusable number falls
   * back to 1. `buildLayeredCostResolver` already guarantees a number, this is
   * just belt-and-braces against a custom `costFor`.
   *
   * The name passed here is the EFFECTIVE one (the upstream method for a
   * translated item): a provider's cost table prices its own method names, so
   * `kiseki_getTokenTransfers` must be charged whatever `ankr_getTokenTransfers`
   * costs, not the implicit 1 (namespace.ts, plan A §4.4).
   */
  private itemCost(method: string): number {
    const cost = this.options.costFor(method)
    return Number.isFinite(cost) && cost >= 0 ? cost : 1
  }

  /**
   * Translate the canonical items of a group and split off the ones whose
   * canonical params are invalid, and the ones this upstream cannot represent.
   *
   * `mapRequest → undefined` means the CLIENT sent something the canonical
   * schema rejects. That is a domain error for that item — final, no regroup,
   * no fetch — and it must never be mistaken for a capability mismatch: the
   * upstream is fine, the request is not (namespace.ts).
   *
   * `buildHttpRequest → { unservable }` is the third case: the params are valid
   * but this upstream cannot represent them. The item regroups to another
   * upstream (cap `"params"`, no runtime note) instead of failing — and no
   * fetch is sent, so no quota is charged for a request that could not work.
   */
  private prepare(group: Group): PreparedGroup {
    const send: OutboundItem[] = []
    const preAnswered: Entry[] = []
    const unservable: UnsupportedItem[] = []

    for (const item of group.items) {
      const translation = this.translations.get(item.method)
      if (translation === undefined) {
        send.push({ item, method: item.method, params: item.params })
        continue
      }

      if ((translation.transport ?? "jsonrpc") === "http") {
        const builder = translation.buildHttpRequest
        if (builder === undefined) {
          // A "http" translation without a request builder cannot send anything.
          // Answer locally and final: a GET to a guessed URL would be worse.
          this.options.deps.logger.error("canonical transport not implemented", {
            upstream: this.instance,
            method: item.method,
            transport: translation.transport,
          })
          preAnswered.push({
            originalIndex: item.originalIndex,
            ok: false,
            error: canonicalTransportUnsupported(item.method),
            final: true,
          })
          continue
        }

        let built: HttpRequestResult
        try {
          built = builder(item.params, group.chain)
        } catch (error) {
          // A throwing builder is a package bug. Treat it as invalid params
          // rather than letting one item take down the whole batch.
          built = undefined
          this.logMappingFailure(item.method, "buildHttpRequest", error)
        }

        if (built === undefined) {
          preAnswered.push({
            originalIndex: item.originalIndex,
            ok: false,
            error: invalidCanonicalParams(item.method),
            final: true,
          })
          continue
        }

        if ("unservable" in built) {
          unservable.push({
            originalIndex: item.originalIndex,
            method: item.method,
            cap: "params",
            providerError: unservableParams(item.method, built.unservable),
          })
          continue
        }

        send.push({ item, method: translation.upstream, params: item.params, http: built })
        continue
      }

      const mapper = translation.mapRequest
      if (mapper === undefined) {
        // A "jsonrpc" translation without a mapper is a package bug.
        this.logMappingFailure(item.method, "mapRequest", new Error("missing mapRequest"))
        preAnswered.push({
          originalIndex: item.originalIndex,
          ok: false,
          error: invalidCanonicalParams(item.method),
          final: true,
        })
        continue
      }

      let mapped: unknown
      try {
        mapped = mapper(item.params, group.chain)
      } catch (error) {
        // A throwing mapRequest is a package bug. Treat it as invalid params
        // rather than letting one item take down the whole batch.
        mapped = undefined
        this.logMappingFailure(item.method, "mapRequest", error)
      }

      if (mapped === undefined) {
        preAnswered.push({
          originalIndex: item.originalIndex,
          ok: false,
          error: invalidCanonicalParams(item.method),
          final: true,
        })
        continue
      }

      send.push({ item, method: translation.upstream, params: mapped })
    }

    return { send, preAnswered, unservable }
  }

  /**
   * Apply `mapResponse` to the successful entries of one attempt.
   *
   * Provider ERRORS are never translated (decision #36: passthrough verbatim).
   * A throw is a package bug, so it becomes a final domain error for that item —
   * retrying another upstream cannot fix a mapping function, and it would burn
   * quota for nothing.
   */
  private mapEntries(
    entries: readonly Entry[],
    sent: readonly OutboundItem[],
    chain: string,
  ): Entry[] {
    const byIndex = new Map(sent.map((outbound) => [outbound.item.originalIndex, outbound]))

    return entries.map((entry) => {
      if (!entry.ok) return entry
      const outbound = byIndex.get(entry.originalIndex)
      if (outbound === undefined) return entry
      const translation = this.translations.get(outbound.item.method)
      if (translation === undefined) return entry

      try {
        return {
          originalIndex: entry.originalIndex,
          ok: true,
          result: translation.mapResponse(entry.result, outbound.item.params, chain),
        }
      } catch (error) {
        this.logMappingFailure(outbound.item.method, "mapResponse", error)
        return {
          originalIndex: entry.originalIndex,
          ok: false,
          error: canonicalMappingFailed(outbound.item.method),
          final: true,
        }
      }
    })
  }

  /** Log a package mapping bug: the method and the message, never a payload. */
  private logMappingFailure(method: string, stage: string, error: unknown): void {
    this.options.deps.logger.error("canonical namespace mapping failed", {
      upstream: this.instance,
      method,
      stage,
      reason: error instanceof Error ? error.message : "unknown",
    })
  }

  /**
   * Quota charged for one HTTP call: the sum over items (design.md §5.5 rule 2),
   * or the single most expensive item when the provider bills per HTTP call.
   *
   * Charging the full sum up front is the conservative reading of "no refund":
   * a partially-failed batch still consumed its items' quota.
   *
   * `costNames` are the EFFECTIVE method names (upstream names for translated
   * items), so a provider's own cost table prices its own methods (plan A §4.4).
   */
  private chargeFor(costNames: readonly string[]): number {
    const perItem = costNames.map((method) => this.itemCost(method))
    if (perItem.length === 0) return 1
    if (this.options.countsBatchAsOne === true) return Math.max(...perItem)
    return perItem.reduce((sum, cost) => sum + cost, 0)
  }

  /**
   * Key eligibility cost. We require only the most expensive single item, so a
   * large batch can still be served by a small bucket (it then goes into debt and
   * refills — conservative, never over-optimistic).
   */
  private eligibilityCost(costNames: readonly string[]): number {
    if (costNames.length === 0) return 1
    return Math.max(...costNames.map((method) => this.itemCost(method)))
  }

  /**
   * Level-2 attempt loop (implementation.md §3). Terminates because every
   * iteration either returns or adds exactly one key to `tried`.
   */
  async attempt(group: Group, ctx: AttemptCtx): Promise<UpstreamOutcome> {
    const { deps, observer } = this.options
    const { logger, now } = deps

    if (this.isSick()) {
      return { kind: "sick", retryAtMs: this.sickUntilMs }
    }

    // Canonical items are rewritten once, before any key is chosen: the cost of
    // the call and the body both depend on the upstream name, not the alias.
    const prepared = this.prepare(group)
    // Nothing left to send (every item was rejected by the canonical schema, or
    // the group was empty): no key is charged and no request leaves the process.
    // Those answers are final domain errors, never mismatches (§4.2).
    if (prepared.send.length === 0) return this.poolOutcome([], prepared, group.chain)
    const costNames = prepared.send.map((outbound) => outbound.method)
    const tried = new Set<string>()
    const charge = this.chargeFor(costNames)
    const eligibility = this.eligibilityCost(costNames)
    let sawServerFailure = false
    let retryAtMs = Number.POSITIVE_INFINITY

    for (;;) {
      const nowMs = now()
      const ready = this.keys.filter(
        (key) => !tried.has(key.label) && key.state.canAfford(eligibility, nowMs),
      )

      if (ready.length === 0) {
        // A configuration diagnosis outranks the capacity/health reading: when
        // every key is parked because the gateway rejected it, waiting is not the
        // answer and `sick` would park the provider for a `.env` problem.
        const misconfigured = this.misconfigured()
        if (misconfigured !== undefined) {
          return misconfigured.status === undefined
            ? { kind: "misconfigured" }
            : { kind: "misconfigured", status: misconfigured.status }
        }
        if (sawServerFailure) return { kind: "sick", retryAtMs: this.earliestReadyAt() }
        return {
          kind: "rate_limited",
          retryAtMs: Number.isFinite(retryAtMs) ? retryAtMs : this.earliestReadyAt(),
        }
      }

      const key = this.pickWeighted(ready, nowMs)
      tried.add(key.label)
      // Deduct synchronously BEFORE the fetch, no refund on failure (§5.5).
      key.state.deduct(charge, nowMs)

      const result = await this.tryKey(key, group, prepared, ctx, charge)

      if (result.stop) return result.outcome

      if (result.reason === "rate_limited") {
        retryAtMs = Math.min(retryAtMs, key.state.readyAtMs(eligibility, now()))
        observer?.onKeyFailover?.(this.instance)
        continue
      }

      if (result.reason === "misconfigured") {
        // A rejected key is a configuration problem, not a sick provider: fail
        // over to the next key (another key on the same instance may be fine), but
        // never accumulate `crossKeyFailures` — that counter exists to park a
        // provider whose HEALTH is failing.
        observer?.onKeyFailover?.(this.instance)
        logger.debug("key failover after configuration rejection", {
          upstream: this.instance,
          apikey: key.label,
        })
        continue
      }

      sawServerFailure = true
      this.crossKeyFailures += 1
      if (this.crossKeyFailures >= this.sickThreshold) {
        this.tripProviderSick()
        return { kind: "sick", retryAtMs: this.sickUntilMs }
      }
      observer?.onKeyFailover?.(this.instance)
      logger.debug("key failover after failure", {
        upstream: this.instance,
        apikey: key.label,
        consecutiveFailures: this.crossKeyFailures,
      })
    }
  }

  /** Weighted-random over ready keys, proportional to remaining credit (#26). */
  private pickWeighted(ready: readonly KeyRef[], nowMs: number): KeyRef {
    if (ready.length === 1) return ready[0]!
    const weights = ready.map((key) => key.state.headroom(nowMs) + WEIGHT_EPSILON)
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    let threshold = this.random() * total
    for (let i = 0; i < ready.length; i += 1) {
      threshold -= weights[i]!
      if (threshold <= 0) return ready[i]!
    }
    return ready[ready.length - 1]!
  }

  /**
   * One HTTP attempt with one key: every sendable item, through its own
   * transport, mapped into the outcome taxonomy. Returns either a terminal
   * outcome for the whole pool or a retry signal for the next key.
   *
   * HTTP and JSON-RPC items share one attempt (one quota deduction): the GETs
   * run first, then the POST batch. A key-level failure on either side aborts
   * the attempt, so the whole group retries on the next key — the same
   * all-or-nothing semantics a failed POST batch already has.
   */
  private async tryKey(
    key: KeyRef,
    group: Group,
    prepared: PreparedGroup,
    ctx: AttemptCtx,
    charge: number,
  ): Promise<KeyAttempt> {
    const { deps, observer } = this.options
    const { logger } = deps

    const httpSend = prepared.send.filter((outbound) => outbound.http !== undefined)
    const rpcSend = prepared.send.filter((outbound) => outbound.http === undefined)
    const verdicts: ItemVerdict[] = []

    for (const outbound of httpSend) {
      const httpResult = await this.tryHttpItem(key, group, outbound)
      if (httpResult.kind === "retry") return { stop: false, reason: httpResult.reason }
      verdicts.push(httpResult.verdict)
    }

    if (rpcSend.length > 0) {
      const rpcResult = await this.tryRpcItems(key, group, rpcSend)
      if (rpcResult.kind === "retry") return { stop: false, reason: rpcResult.reason }
      if (rpcResult.kind === "stop") return { stop: true, outcome: rpcResult.outcome }
      verdicts.push(...rpcResult.verdicts)
    }

    key.state.markSuccess()
    this.crossKeyFailures = 0

    const outcome = this.poolOutcome(verdicts, prepared, group.chain)
    observer?.onKeyAttempt?.(this.instance, key.label, outcome.kind)
    logger.debug("upstream attempt", {
      upstream: this.instance,
      apikey: key.label,
      attempt: ctx.attempt,
      items: group.items.length,
      charged: charge,
      outcome: outcome.kind,
    })
    return { stop: true, outcome }
  }

  /**
   * One GET for one HTTP item, classified on its own (result.ts `classifyRest`).
   *
   * A per-item verdict (result, domain error, capability mismatch) joins the
   * attempt's verdicts; a key-level signal (rate limit, sickness, bad config)
   * aborts the whole attempt so the group retries on the next key.
   */
  private async tryHttpItem(
    key: KeyRef,
    group: Group,
    outbound: OutboundItem,
  ): Promise<
    | { kind: "verdict"; verdict: ItemVerdict }
    | { kind: "retry"; reason: RetryReason }
  > {
    const { deps, observer } = this.options
    const { logger, now } = deps
    const http = outbound.http!

    const url = buildHttpUrl(this.options.url(key.state.token), http)
    const response = await getText({
      url,
      timeoutMs: this.options.timeoutMs ?? group.timeoutMs,
      now,
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      headers: {
        ...(this.options.headers === undefined
          ? {}
          : this.options.headers(key.state.token)),
        ...(http.refererPath === undefined
          ? {}
          : { referer: refererFor(url, http.refererPath) }),
      },
    })
    observer?.onLatency?.(this.instance, response.latencyMs)

    const verdict = classifyRest(response, outbound.item, now(), {
      ...(this.options.matchCapability === undefined
        ? {}
        : { matchCapability: this.options.matchCapability }),
      onCapabilityMismatch: (item, cap) => {
        observer?.onCapabilityMismatch?.(this.instance, item.method, cap)
        logger.warn("capability mismatch", {
          upstream: this.instance,
          method: item.method,
          cap,
        })
      },
    })

    switch (verdict.kind) {
      case "result":
      case "domain_error":
      case "capability_mismatch":
        return { kind: "verdict", verdict }
      case "rate_limited": {
        key.state.markRateLimited(now(), verdict.retryAfterMs)
        observer?.onKeyAttempt?.(this.instance, key.label, "rate_limited")
        logger.warn("apikey rate limited", {
          upstream: this.instance,
          apikey: key.label,
          ...(verdict.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: verdict.retryAfterMs }),
        })
        return { kind: "retry", reason: "rate_limited" }
      }
      case "misconfigured": {
        key.state.markFailure(now(), "misconfigured", verdict.status)
        observer?.onKeyAttempt?.(this.instance, key.label, "misconfigured")
        logger.warn("upstream rejected the call as misconfigured", {
          upstream: this.instance,
          apikey: key.label,
          status: verdict.status,
        })
        return { kind: "retry", reason: "misconfigured" }
      }
      case "server_error": {
        // A GET serves a read-only canonical method, so a transport failure is
        // always a safe retry — there is no sendRaw ambiguity to preserve here.
        key.state.markFailure(now())
        observer?.onKeyAttempt?.(this.instance, key.label, "server_error")
        logger.warn("upstream failure", {
          upstream: this.instance,
          apikey: key.label,
          reason: verdict.reason,
        })
        return { kind: "retry", reason: "server_error" }
      }
    }
  }

  /**
   * The JSON-RPC items of one attempt as one POST batch, mapped through the
   * full provider-result matrix (design.md §11.2). Returns the per-item
   * verdicts, a retry signal for the next key, or a terminal `ambiguous`
   * outcome for sendRaw. The key-success mark and the final outcome stay with
   * the caller (`tryKey`), which merges these verdicts with the HTTP ones.
   */
  private async tryRpcItems(
    key: KeyRef,
    group: Group,
    rpcSend: readonly OutboundItem[],
  ): Promise<
    | { kind: "verdicts"; verdicts: ItemVerdict[] }
    | { kind: "retry"; reason: RetryReason }
    | { kind: "stop"; outcome: UpstreamOutcome }
  > {
    const { deps, observer } = this.options
    const { logger, now } = deps
    const nonIdempotent = group.idempotency === "NON_IDEMPOTENT"

    const postOptions: PostJsonOptions = {
      url: this.options.url(key.state.token),
      body: buildRequests(rpcSend),
      timeoutMs: this.options.timeoutMs ?? group.timeoutMs,
      now,
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      ...(this.options.headers === undefined
        ? {}
        : { headers: this.options.headers(key.state.token) }),
    }

    const response = await postJson(postOptions)
    observer?.onLatency?.(this.instance, response.latencyMs)

    // Transport failures first: for sendRaw the distinction between "never
    // reached the node" and "unknown" is the whole ballgame (design.md §11.3).
    if (response.kind === "transport_error") {
      if (nonIdempotent && response.reachedNode) {
        key.state.markFailure(now())
        observer?.onKeyAttempt?.(this.instance, key.label, "ambiguous")
        logger.warn("sendRaw ambiguous", {
          upstream: this.instance,
          apikey: key.label,
          reason: response.reason,
        })
        return { kind: "stop", outcome: { kind: "ambiguous" } }
      }
      key.state.markFailure(now())
      observer?.onKeyAttempt?.(this.instance, key.label, `transport:${response.reason}`)
      logger.warn("upstream transport failure", {
        upstream: this.instance,
        apikey: key.label,
        reason: response.reason,
        reachedNode: response.reachedNode,
      })
      return { kind: "retry", reason: "server_error" }
    }

    const responseClass = classifyResponse(response, now())

    switch (responseClass.kind) {
      case "rate_limited": {
        key.state.markRateLimited(now(), responseClass.retryAfterMs)
        observer?.onKeyAttempt?.(this.instance, key.label, "rate_limited")
        logger.warn("apikey rate limited", {
          upstream: this.instance,
          apikey: key.label,
          ...(responseClass.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: responseClass.retryAfterMs }),
        })
        return { kind: "retry", reason: "rate_limited" }
      }

      case "unauthorized": {
        // 401/403 is the gateway rejecting the key, not the provider being sick:
        // same class of problem as a 4xx that never became a JSON-RPC answer.
        key.state.markFailure(now(), "misconfigured", responseClass.status)
        observer?.onKeyAttempt?.(this.instance, key.label, "unauthorized")
        logger.warn("apikey rejected by provider", {
          upstream: this.instance,
          apikey: key.label,
          status: responseClass.status,
          reason: responseClass.reason,
        })
        return { kind: "retry", reason: "misconfigured" }
      }

      case "misconfigured": {
        // The body was not a JSON-RPC envelope, so no node ever answered this
        // call. Never log the body: a gateway error page is not guaranteed to be
        // free of secrets.
        key.state.markFailure(now(), "misconfigured", responseClass.status)
        if (nonIdempotent) {
          // We cannot prove the request never reached the node, so the sendRaw
          // contract still stops BOTH levels (invariant 3). The key keeps the
          // configuration reason, so later requests during the cooldown get a
          // truthful `-32008` instead of a phantom `-32005`.
          observer?.onKeyAttempt?.(this.instance, key.label, "ambiguous")
          logger.warn("sendRaw ambiguous", {
            upstream: this.instance,
            apikey: key.label,
            status: responseClass.status,
            reason: "misconfigured",
          })
          return { kind: "stop", outcome: { kind: "ambiguous" } }
        }
        observer?.onKeyAttempt?.(this.instance, key.label, "misconfigured")
        logger.warn("upstream rejected the call as misconfigured", {
          upstream: this.instance,
          apikey: key.label,
          status: responseClass.status,
        })
        return { kind: "retry", reason: "misconfigured" }
      }

      case "server_error": {
        key.state.markFailure(now())
        if (nonIdempotent) {
          // Timeout / reset / 5xx: we cannot know whether the tx reached the
          // node. Stop BOTH levels (design.md §11.3).
          observer?.onKeyAttempt?.(this.instance, key.label, "ambiguous")
          logger.warn("sendRaw ambiguous", {
            upstream: this.instance,
            apikey: key.label,
            reason: responseClass.reason,
          })
          return { kind: "stop", outcome: { kind: "ambiguous" } }
        }
        observer?.onKeyAttempt?.(this.instance, key.label, "server_error")
        logger.warn("upstream failure", {
          upstream: this.instance,
          apikey: key.label,
          reason: responseClass.reason,
        })
        return { kind: "retry", reason: "server_error" }
      }

      case "client_error":
      case "ok":
        break
    }

    // Classification runs over the items actually SENT (client-side view), so a
    // pre-answered canonical item is not mistaken for a missing envelope, and a
    // mismatch is reported (and regrouped) under the canonical name while the
    // capsig table still sees the provider error verbatim.
    const classified = classifyBody(
      response.text,
      rpcSend.map((outbound) => outbound.item),
      {
        ...(this.options.matchCapability === undefined
          ? {}
          : { matchCapability: this.options.matchCapability }),
        onCapabilityMismatch: (item, cap) => {
          observer?.onCapabilityMismatch?.(this.instance, item.method, cap)
          logger.warn("capability mismatch", {
            upstream: this.instance,
            method: item.method,
            cap,
          })
        },
      },
    )

    if (classified.verdicts.length === 0 || classified.missing.length > 0) {
      // Broken or partial body: not authoritative. READ → next key; sendRaw →
      // ambiguous, because we cannot tell whether the tx was accepted.
      key.state.markFailure(now())
      if (nonIdempotent) {
        observer?.onKeyAttempt?.(this.instance, key.label, "ambiguous")
        logger.warn("sendRaw ambiguous", {
          upstream: this.instance,
          apikey: key.label,
          reason: "unparseable response",
        })
        return { kind: "stop", outcome: { kind: "ambiguous" } }
      }
      observer?.onKeyAttempt?.(this.instance, key.label, "bad_body")
      return { kind: "retry", reason: "server_error" }
    }

    return { kind: "verdicts", verdicts: classified.verdicts }
  }

  /**
   * implementation.md §3 `poolOutcome`:
   *   - every item mismatched  → `unsupported` (regroup all, #34)
   *   - some mismatched        → `success` + `unsupportedItems`
   *   - only node answers      → `domain_error` (final, no failover)
   *   - otherwise              → `success`
   *
   * Entries whose canonical params were invalid were answered before the fetch;
   * they are merged back here so the router sees one complete entry set for the
   * items it handed over (implementation.md §2). They are real node-style
   * answers — final domain errors — so they are never regrouped.
   *
   * Items whose params this upstream cannot represent were also decided before
   * the fetch; they join `unsupported` the same way a runtime mismatch does,
   * except their cap is `"params"` (no runtime note, capsig.ts).
   */
  private poolOutcome(
    verdicts: readonly ItemVerdict[],
    prepared: PreparedGroup,
    chain: string,
  ): UpstreamOutcome {
    const unsupported: UnsupportedItem[] = [...prepared.unservable]
    const answered: Entry[] = [...prepared.preAnswered]

    for (const verdict of verdicts) {
      if (verdict.kind === "capability_mismatch") {
        unsupported.push(verdict.item)
        continue
      }
      const entry = verdictToEntry(verdict)
      if (entry === undefined) continue
      answered.push(entry)
    }

    // Success results are translated into the canonical shape here: the raw
    // provider result never leaves the pool for a canonical item. Provider
    // errors inside `entries` are already verbatim and stay untouched (#36).
    const entries = this.mapEntries(answered, prepared.send, chain)

    // Counted AFTER mapping, so a package that cannot map a real answer is
    // classified by what the client actually receives.
    const resultCount = entries.filter((entry) => entry.ok).length
    const errorCount = entries.length - resultCount

    if (unsupported.length > 0 && entries.length === 0) {
      return { kind: "unsupported", items: unsupported }
    }
    if (unsupported.length > 0) {
      return { kind: "success", entries, unsupportedItems: unsupported }
    }
    if (entries.length > 0 && resultCount === 0 && errorCount > 0) {
      return { kind: "domain_error", entries }
    }
    return { kind: "success", entries }
  }

  /** Provider-level sick cooldown, exponential 1s → 60s (design.md §13). */
  private tripProviderSick(): void {
    this.sickLevel += 1
    const backoffMs = Math.min(SICK_CAP_MS, SICK_BASE_MS * 2 ** (this.sickLevel - 1))
    this.sickUntilMs = this.options.deps.now() + backoffMs
    this.crossKeyFailures = 0
    this.options.deps.logger.warn("provider sick", {
      upstream: this.instance,
      cooldownMs: backoffMs,
    })
  }
}

/**
 * Base URL + relative path + query, with values URL-encoded. The base comes
 * from the instance's `url_template` (the `{apikey}` placeholder, if any, was
 * already substituted); the path and query come from the translation.
 */
const buildHttpUrl = (base: string, http: HttpRequestDescriptor): string => {
  const trimmedBase = base.endsWith("/") ? base.slice(0, -1) : base
  const path = http.path.startsWith("/") ? http.path : `/${http.path}`
  const query =
    http.query === undefined ? "" : `?${new URLSearchParams(http.query).toString()}`
  return `${trimmedBase}${path}${query}`
}

/**
 * Absolute `Referer` for a browser-header upstream, built from the request's
 * own origin plus the page path the translation named (e.g. `/address/0x…`).
 */
const refererFor = (url: string, refererPath: string): string => {
  const path = refererPath.startsWith("/") ? refererPath : `/${refererPath}`
  try {
    return `${new URL(url).origin}${path}`
  } catch {
    return path
  }
}

/**
 * Single item → object; batch → array. Ids are passed through untouched.
 *
 * Works from the OUTBOUND view of a group, which is the client's items unless a
 * canonical translation rewrote method/params (`prepare`).
 */
const buildRequests = (items: readonly OutboundItem[]): unknown => {
  const requests = items.map((outbound) => ({
    jsonrpc: "2.0",
    id: outbound.item.id,
    method: outbound.method,
    params: outbound.params,
  }))
  return requests.length === 1 ? requests[0] : requests
}

/** Same body, built straight from a group whose items are all sent as-is. */
export const buildBody = (group: Group): unknown =>
  buildRequests(group.items.map((item) => ({ item, method: item.method, params: item.params })))

export type AdapterHooks = {
  matchCapability?: CapabilityErrorMatcher
  /**
   * Provider default cost table. It is the OUTERMOST layer: an instance's config
   * `costs:` overrides it (design.md §15 "CU asli (override)"), and only then do
   * the global `defaults.costs` apply (design.md §5.3).
   */
  costs?: CostTable
  headers?(token: string): Record<string, string>
  countsBatchAsOne?: boolean
  observer?: PoolObserver
  random?(): number
  /**
   * Canonical-namespace table: the `kiseki_*` methods this provider can serve and
   * how to map them. Absent/empty = no canonical coverage (namespace.ts).
   */
  translations?: readonly MethodTranslation[]
}

/**
 * Build an `UpstreamAdapter` from a pool plus the provider's thin hooks.
 * Provider packages call this; the pool engine itself stays provider-agnostic
 * (design.md §7.3).
 */
export const createPoolAdapter = (
  cfg: UpstreamInstanceConfig,
  deps: CoreDeps,
  hooks: AdapterHooks = {},
): UpstreamAdapter => {
  // design.md §5.3: instance override ?? provider default ?? global default ?? 1.
  const costFor = buildLayeredCostResolver([cfg.costs, hooks.costs, deps.globalCosts])
  const countsBatchAsOne =
    cfg.counts_batch_as_one_request ?? hooks.countsBatchAsOne ?? false
  // A provider hook wins for its own instance; the process-wide seam is the
  // fallback (design.md §18.1: level-2 attempts must be observable).
  const observer = hooks.observer ?? deps.poolObserver

  const pool = new ApikeyPool({
    instance: cfg.name,
    provider: cfg.provider,
    keys: cfg.apikeys.map((key) => ({
      token: key.token,
      label: key.label,
      buckets: key.buckets,
    })),
    url: (token) => cfg.url_template.replaceAll("{apikey}", token),
    costFor,
    ...(hooks.matchCapability === undefined
      ? {}
      : { matchCapability: hooks.matchCapability }),
    countsBatchAsOne,
    ...(hooks.headers === undefined ? {} : { headers: hooks.headers }),
    ...(cfg.timeout_ms === undefined ? {} : { timeoutMs: cfg.timeout_ms }),
    ...(hooks.translations === undefined ? {} : { translations: hooks.translations }),
    deps,
    ...(observer === undefined ? {} : { observer }),
    ...(hooks.random === undefined ? {} : { random: hooks.random }),
  })

  // Canonical coverage is DERIVED, never written in config: a `kiseki_*` method
  // is advertised only when the upstream method behind it is covered by
  // `cfg.methods` (namespace.ts). An instance without translations therefore
  // looks exactly as it did before: `kiseki_*` is uncovered, and pre-flight
  // rejects it with -32601 instead of routing it somewhere it cannot be served.
  const methods = [
    ...cfg.methods,
    ...coveredCanonicalMethods(cfg.methods, hooks.translations ?? []),
  ]

  return {
    name: cfg.name,
    provider: cfg.provider,
    capability: () => ({ methods, archive: cfg.archive }),
    weight: () => pool.weight(),
    earliestReadyAt: () => pool.earliestReadyAt(),
    misconfigured: () => pool.misconfigured(),
    attempt: (group, ctx) => pool.attempt(group, ctx),
  }
}
