import type { MisconfiguredState } from "../adapter.js"
import { KeyHealthState } from "../bucket.js"
import { getText, postJson, type PostJsonOptions } from "../http.js"
import { canonicalMappingFailed, canonicalTransportUnsupported, invalidCanonicalParams, isCanonicalDomainError, isHttpPlanDone, isRpcPlanDone, isUnservableRequest, unservableParams, type HttpRequestDescriptor, type HttpRequestResult, type HttpRequestStep, type MethodTranslation, type RpcRequestDescriptor, type RpcRequestResult, type RpcRequestStep } from "../canonical/namespace.js"
import { classifyBody, classifyResponse, classifyRest, verdictToEntry, type ItemVerdict } from "../result.js"
import type { AttemptCtx, Group } from "../types/group.js"
import type { Entry, UnsupportedItem, ProviderOutcome } from "../types/outcome.js"
import type { KeyAttempt, KeyRef, OutboundItem, ApikeyPoolOptions, PreparedGroup, RetryReason } from "./types.js"
import { buildHttpUrl, buildRequests, refererFor } from "./body.js"

/** Weight floor so a ready-but-drained key still has a non-zero chance. */
const WEIGHT_EPSILON = 1e-9
/** Distinct keys failing in a row before the whole provider is parked. */
const DEFAULT_SICK_THRESHOLD = 3
/** Exponential provider cooldown bounds. */
const SICK_BASE_MS = 1000
const SICK_CAP_MS = 60_000

export class ApikeyPool {
  readonly instance: string
  readonly provider: string
  private readonly options: ApikeyPoolOptions
  private readonly keys: KeyRef[]
  private readonly random: () => number
  private readonly sickThreshold: number
  /** Canonical name → translation. Empty when the package serves none. */
  private readonly translations: ReadonlyMap<string, MethodTranslation>
  /** Consecutive key failures across distinct keys. */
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
      state: options.deps.bucketRegistry.get(
        options.provider,
        key.token,
        key.buckets,
        key.sharedBucket,
      ),
      // Fresh health per (instance, key): a diagnosis formed on this instance
      // must never leak onto another chain that shares the same token.
      health: new KeyHealthState(),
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
      cooldownMs: key.health.cooldownRemainingMs(nowMs),
    }))
  }

  /**
   * Total headroom over usable apikeys. A key in cooldown contributes 0: it
   * cannot serve, so it is not a "key-equivalent of free capacity".
   */
  weight(): number {
    const nowMs = this.options.deps.now()
    let total = 0
    for (const key of this.keys) {
      if (key.health.cooldownRemainingMs(nowMs) > 0) continue
      total += key.state.headroom(nowMs)
    }
    return total
  }

  /** Earliest moment any apikey could serve (cost floor 1), for Retry-After. */
  earliestReadyAt(): number {
    const nowMs = this.options.deps.now()
    let earliest = Number.POSITIVE_INFINITY
    for (const key of this.keys) {
      const readyAt = Math.max(
        key.health.readyAtMs(nowMs),
        key.state.readyAtCredits(1, nowMs),
      )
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
   * Configuration diagnosis derived from THIS instance's key health, never
   * stored on the pool.
   *
   * The instance counts as misconfigured only when EVERY key is cooling down with
   * `cooldownReason === "misconfigured"`. A key that was never tried (out of
   * credit), or one cooling down for health or capacity, disqualifies the
   * diagnosis: those keys will recover, so `-32005` with a Retry-After is the
   * truthful answer, not `-32008`.
   *
   * Health is per (instance, key): a diagnosis formed on this instance is
   * invisible to the other chain instances that share the same token, so a
   * chain-scoped rejection (e.g. a key not allowed for that blockchain) can
   * no longer park every chain.
   */
  misconfigured(): MisconfiguredState | undefined {
    if (this.keys.length === 0) return undefined
    const nowMs = this.options.deps.now()

    let untilMs = Number.POSITIVE_INFINITY
    let status: number | undefined
    for (const key of this.keys) {
      if (key.health.activeCooldownReason(nowMs) !== "misconfigured") return undefined
      const remaining = key.health.cooldownRemainingMs(nowMs)
      const keyUntilMs = nowMs + remaining
      if (keyUntilMs < untilMs) {
        untilMs = keyUntilMs
        // The status belongs to the key that recovers first: that is the key whose
        // next answer will re-derive the truth for the whole instance.
        status = key.health.misconfiguredHttpStatus(nowMs)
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
   * costs, not the implicit 1.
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
   * `{ unservable }` (from `buildHttpRequest`, or from a JSON-RPC
   * `mapRequest`) is the third case: the params are valid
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

        if (built === undefined || (Array.isArray(built) && built.length === 0)) {
          // An empty plan is a package bug: a builder that returns no GET at
          // all is answered like one that returned invalid params.
          if (Array.isArray(built)) {
            this.logMappingFailure(item.method, "buildHttpRequest", new Error("empty step list"))
          }
          preAnswered.push({
            originalIndex: item.originalIndex,
            ok: false,
            error: invalidCanonicalParams(item.method),
            final: true,
          })
          continue
        }

        if (isHttpPlanDone(built)) {
          // `{ done: true }` is only meaningful from a step function inside
          // a plan (namespace.ts `HttpPlanDone`): a top-level builder
          // returning it is a package bug, answered like invalid params.
          this.logMappingFailure(item.method, "buildHttpRequest", new Error("top-level done"))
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

        // A single descriptor or a step list: the plan is stored, not
        // executed here — `tryHttpItem` runs it, one step at a time, inside
        // one key attempt.
        send.push({ item, method: translation.upstream, params: item.params, http: built })
        continue
      }

      // A plan translation runs its plan; `mapRequest` is not consulted
      // (namespace.ts). The branch mirrors the HTTP one above: the plan
      // is stored, not executed here — `tryRpcPlanItem` runs it, one
      // step at a time, inside one key attempt.
      if (translation.buildRpcPlan !== undefined) {
        let built: RpcRequestResult
        try {
          built = translation.buildRpcPlan(item.params, group.chain)
        } catch (error) {
          // A throwing builder is a package bug. Treat it as invalid
          // params rather than letting one item take down the whole batch.
          built = undefined
          this.logMappingFailure(item.method, "buildRpcPlan", error)
        }

        if (built === undefined || (Array.isArray(built) && built.length === 0)) {
          // An empty plan is a package bug: a builder that returns no
          // call at all is answered like one that returned invalid params.
          if (Array.isArray(built)) {
            this.logMappingFailure(item.method, "buildRpcPlan", new Error("empty step list"))
          }
          preAnswered.push({
            originalIndex: item.originalIndex,
            ok: false,
            error: invalidCanonicalParams(item.method),
            final: true,
          })
          continue
        }

        if (isRpcPlanDone(built)) {
          // `{ done: true }` is only meaningful from a step function
          // inside a plan (namespace.ts `RpcPlanDone`): a top-level
          // builder returning it is a package bug, answered like
          // invalid params.
          this.logMappingFailure(item.method, "buildRpcPlan", new Error("top-level done"))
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

        // Charge every step: a fixed step under its own method name, a
        // function step under the translation's upstream name (its method
        // is only known once earlier results arrive).
        const steps: RpcRequestStep[] = Array.isArray(built) ? built : [built]
        send.push({
          item,
          method: translation.upstream,
          params: item.params,
          rpcPlan: built,
          costNames: steps.map((step) =>
            typeof step === "function" ? translation.upstream : step.method,
          ),
        })
        continue
      }

      const mapper = translation.mapRequest
      if (mapper === undefined) {
        // A "jsonrpc" translation without a mapper (and without a plan)
        // is a package bug.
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

      if (isUnservableRequest(mapped)) {
        // The JSON-RPC counterpart of an HTTP builder's `{ unservable }`:
        // valid params this upstream cannot represent regroup instead of
        // failing the item.
        unservable.push({
          originalIndex: item.originalIndex,
          method: item.method,
          cap: "params",
          providerError: unservableParams(item.method, mapped.unservable),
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
   * Provider ERRORS are never translated: they pass through verbatim.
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
        // A domain error (e.g. a token with no price entry) is not a mapping
        // bug: surface the carried error verbatim so the client can tell a
        // missing datum apart from a broken mapper. Still final — retrying
        // another upstream cannot fix a missing datum at this provider.
        if (isCanonicalDomainError(error)) {
          this.options.deps.logger.error("canonical domain error", {
            upstream: this.instance,
            method: outbound.item.method,
            reason: error.error.message,
          })
          return {
            originalIndex: entry.originalIndex,
            ok: false,
            error: error.error,
            final: true,
          }
        }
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
   * Quota charged for one HTTP call: the sum over items,
   * or the single most expensive item when the provider bills per HTTP call.
   *
   * Charging the full sum up front is the conservative reading of "no refund":
   * a partially-failed batch still consumed its items' quota.
   *
   * `costNames` are the EFFECTIVE method names (upstream names for translated
   * items), so a provider's own cost table prices its own methods.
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
   * Level-2 attempt loop. Terminates because every
   * iteration either returns or adds exactly one key to `tried`.
   */
  async attempt(group: Group, ctx: AttemptCtx): Promise<ProviderOutcome> {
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
    // Those answers are final domain errors, never mismatches.
    if (prepared.send.length === 0) return this.poolOutcome([], prepared, group.chain)
    // An RPC plan item contributes one cost name per step (types.ts
    // `costNames`); every other item contributes its single method. The
    // eligibility floor stays the most expensive single name, so a plan
    // is gated on its priciest step, not on its sum.
    const costNames = prepared.send.flatMap(
      (outbound) => outbound.costNames ?? [outbound.method],
    )
    const tried = new Set<string>()
    const charge = this.chargeFor(costNames)
    const eligibility = this.eligibilityCost(costNames)
    let sawServerFailure = false
    let retryAtMs = Number.POSITIVE_INFINITY

    for (;;) {
      const nowMs = now()
      const ready = this.keys.filter(
        (key) =>
          !tried.has(key.label) &&
          key.health.cooldownRemainingMs(nowMs) === 0 &&
          key.state.canAffordCredits(eligibility, nowMs),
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
        // When no key was even tried (every key cooling down or
        // short of the eligibility cost), the retry moment must
        // still price this group's cost: the cost-floor-1
        // `earliestReadyAt` can already be in the past while the
        // bucket holds 1 credit against a 255-credit chunk, and a
        // caller that trusts it fails fast instead of waiting for
        // the refill that would actually serve the group.
        const affordableAt = Math.min(
          ...this.keys.map((key) =>
            Math.max(key.health.readyAtMs(nowMs), key.state.readyAtCredits(eligibility, nowMs)),
          ),
        )
        return {
          kind: "rate_limited",
          retryAtMs: Number.isFinite(retryAtMs)
            ? Math.min(retryAtMs, affordableAt)
            : affordableAt,
        }
      }

      const key = this.pickWeighted(ready, nowMs)
      tried.add(key.label)
      // Deduct synchronously BEFORE the fetch, no refund on failure.
      key.state.deduct(charge, nowMs)

      const result = await this.tryKey(key, group, prepared, ctx, charge)

      if (result.stop) return result.outcome

      if (result.reason === "rate_limited") {
        retryAtMs = Math.min(
          retryAtMs,
          Math.max(key.health.readyAtMs(now()), key.state.readyAtCredits(eligibility, now())),
        )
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

  /** Weighted-random over ready keys, proportional to remaining credit. */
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
   * HTTP, RPC-plan and JSON-RPC items share one attempt (one quota
   * deduction): the GETs run first, then the plan steps, then the POST
   * batch. A key-level failure on any side aborts the attempt, so the
   * whole group retries on the next key — the same all-or-nothing
   * semantics a failed POST batch already has.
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
    const planSend = prepared.send.filter((outbound) => outbound.rpcPlan !== undefined)
    const rpcSend = prepared.send.filter(
      (outbound) => outbound.http === undefined && outbound.rpcPlan === undefined,
    )
    const verdicts: ItemVerdict[] = []

    for (const outbound of httpSend) {
      const httpResult = await this.tryHttpItem(key, group, outbound)
      if (httpResult.kind === "retry") return { stop: false, reason: httpResult.reason }
      verdicts.push(httpResult.verdict)
    }

    for (const outbound of planSend) {
      const planResult = await this.tryRpcPlanItem(key, group, outbound)
      if (planResult.kind === "retry") return { stop: false, reason: planResult.reason }
      verdicts.push(planResult.verdict)
    }

    if (rpcSend.length > 0) {
      const rpcResult = await this.tryRpcItems(key, group, rpcSend)
      if (rpcResult.kind === "retry") return { stop: false, reason: rpcResult.reason }
      if (rpcResult.kind === "stop") return { stop: true, outcome: rpcResult.outcome }
      verdicts.push(...rpcResult.verdicts)
    }

    key.health.markSuccess()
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
   * The GET plan of one HTTP item, executed step by step in ONE key attempt
   * (namespace.ts). A single descriptor is a one-step plan; a step list runs
   * in order, each step's GET classified on its own by `classifyRest`. A
   * step function may end the plan early by returning `{ done: true }`
   * (`HttpPlanDone`): the remaining steps are skipped and the bodies
   * collected so far are the answer.
   *
   * A per-item verdict (result, domain error, capability mismatch) ends the
   * item; a key-level signal (rate limit, sickness, bad config) aborts the
   * whole attempt so the group retries on the next key — from step 1, with
   * the earlier step bodies discarded. No partial answer is ever kept.
   *
   * On success the verdict carries the single body for a one-step plan, or
   * the bodies in step order for a multi-step plan, so `mapResponse` receives
   * them in the shape the translation contract promises.
   */
  private async tryHttpItem(
    key: KeyRef,
    group: Group,
    outbound: OutboundItem,
  ): Promise<
    | { kind: "verdict"; verdict: ItemVerdict }
    | { kind: "retry"; reason: RetryReason }
  > {
    const steps: HttpRequestStep[] = Array.isArray(outbound.http)
      ? outbound.http
      : [outbound.http!]
    const bodies: unknown[] = []

    for (const step of steps) {
      const resolved = this.resolveHttpStep(step, bodies, outbound)
      if (resolved.kind === "done") {
        // A step function ended the plan early (namespace.ts `HttpPlanDone`):
        // the bodies collected so far are the whole answer. The remaining
        // steps are skipped, not fetched.
        break
      }
      if (resolved.kind !== "descriptor") {
        return { kind: "verdict", verdict: resolved.verdict }
      }
      const fetched = await this.fetchHttpStep(key, group, outbound, resolved.descriptor)
      if (fetched.kind === "retry") return { kind: "retry", reason: fetched.reason }
      if (fetched.kind === "verdict") return { kind: "verdict", verdict: fetched.verdict }
      bodies.push(fetched.body)
    }

    return {
      kind: "verdict",
      verdict: {
        kind: "result",
        originalIndex: outbound.item.originalIndex,
        result: steps.length === 1 ? bodies[0] : bodies,
      },
    }
  }

  /**
   * Resolve one plan step to the GET it sends. A fixed step is already a
   * descriptor; a function step builds one from the bodies so far.
   *
   * A function that returns `undefined` — or throws, or returns a whole new
   * plan — is a package bug answered like an invalid builder: a final domain
   * error, no fetch for this step. `{ unservable }` regroups the whole item
   * (cap `"params"`, no runtime note), exactly like the top-level builder
   * returning it in `prepare()`.
   */
  private resolveHttpStep(
    step: HttpRequestStep,
    previousBodies: readonly unknown[],
    outbound: OutboundItem,
  ):
    | { kind: "descriptor"; descriptor: HttpRequestDescriptor }
    | { kind: "done" }
    | { kind: "verdict"; verdict: ItemVerdict } {
    const invalid: ItemVerdict = {
      kind: "domain_error",
      originalIndex: outbound.item.originalIndex,
      error: invalidCanonicalParams(outbound.item.method),
    }
    if (typeof step !== "function") return { kind: "descriptor", descriptor: step }

    let built: HttpRequestResult
    try {
      built = step([...previousBodies])
    } catch (error) {
      // A throwing step function is a package bug, like a throwing builder in
      // `prepare()`: answer invalid params rather than taking down the batch.
      this.logMappingFailure(outbound.item.method, "buildHttpRequest", error)
      return { kind: "verdict", verdict: invalid }
    }

    // A step function ending its plan early (namespace.ts `HttpPlanDone`):
    // the caller stops the step loop and answers with the bodies so far.
    if (isHttpPlanDone(built)) {
      return { kind: "done" }
    }

    if (built === undefined || Array.isArray(built)) {
      // A step function returns ONE next GET (or nothing, or unservable): a
      // whole plan here is a package bug, answered the same way.
      if (Array.isArray(built)) {
        this.logMappingFailure(
          outbound.item.method,
          "buildHttpRequest",
          new Error("step function returned a plan"),
        )
      }
      return { kind: "verdict", verdict: invalid }
    }

    if ("unservable" in built) {
      return {
        kind: "verdict",
        verdict: {
          kind: "capability_mismatch",
          item: {
            originalIndex: outbound.item.originalIndex,
            method: outbound.item.method,
            cap: "params",
            providerError: unservableParams(outbound.item.method, built.unservable),
          },
        },
      }
    }

    return { kind: "descriptor", descriptor: built }
  }

  /**
   * One GET for one resolved step, classified on its own (result.ts
   * `classifyRest`).
   *
   * A body continues the plan; a per-item verdict (result, domain error,
   * capability mismatch) ends the item; a key-level signal (rate limit,
   * sickness, bad config) aborts the whole attempt so the group retries on
   * the next key.
   */
  private async fetchHttpStep(
    key: KeyRef,
    group: Group,
    outbound: OutboundItem,
    http: HttpRequestDescriptor,
  ): Promise<
    | { kind: "body"; body: unknown }
    | { kind: "verdict"; verdict: ItemVerdict }
    | { kind: "retry"; reason: RetryReason }
  > {
    const { deps, observer } = this.options
    const { logger, now } = deps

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
        return { kind: "body", body: verdict.result }
      case "domain_error":
      case "capability_mismatch":
        return { kind: "verdict", verdict }
      case "rate_limited": {
        // Drain the SHARED buckets first: every instance sees the limit
        // through its credit check. Park only this instance's health.
        const nowMs = now()
        key.state.drain(nowMs)
        const untilMs =
          verdict.retryAfterMs !== undefined && verdict.retryAfterMs > nowMs
            ? verdict.retryAfterMs
            : key.state.readyAtCredits(1, nowMs)
        key.health.markRateLimited(untilMs)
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
        key.health.markFailure(now(), "misconfigured", verdict.status)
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
        key.health.markFailure(now())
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
   * The RPC plan of one item, executed step by step in ONE key attempt
   * (namespace.ts). A single descriptor is a one-step plan; a step list
   * runs in order, each step sent as its own single-object POST and
   * classified on its own. A step function may end the plan early by
   * returning `{ done: true }` (`RpcPlanDone`): the remaining steps are
   * skipped and the results collected so far are the answer.
   *
   * A per-item verdict (domain error, capability mismatch) ends the
   * item; a key-level signal (rate limit, sickness, bad config) aborts
   * the whole attempt so the group retries on the next key — from
   * step 1, with the earlier step results discarded. No partial answer
   * is ever kept.
   *
   * On success the verdict carries the step results as an array in step
   * order — always an array, even for a one-step plan, because a step
   * result may itself be an array (a trace list) and the two shapes
   * must not be confusable in `mapResponse`.
   */
  private async tryRpcPlanItem(
    key: KeyRef,
    group: Group,
    outbound: OutboundItem,
  ): Promise<
    | { kind: "verdict"; verdict: ItemVerdict }
    | { kind: "retry"; reason: RetryReason }
  > {
    const steps: RpcRequestStep[] = Array.isArray(outbound.rpcPlan)
      ? outbound.rpcPlan
      : [outbound.rpcPlan!]
    const results: unknown[] = []

    for (const step of steps) {
      const resolved = this.resolveRpcStep(step, results, outbound)
      if (resolved.kind === "done") {
        // A step function ended the plan early (namespace.ts
        // `RpcPlanDone`): the results collected so far are the whole
        // answer. The remaining steps are skipped, not sent.
        break
      }
      if (resolved.kind !== "descriptor") {
        return { kind: "verdict", verdict: resolved.verdict }
      }
      const fetched = await this.fetchRpcStep(key, group, outbound, resolved.descriptor)
      if (fetched.kind === "retry") return { kind: "retry", reason: fetched.reason }
      if (fetched.kind === "verdict") return { kind: "verdict", verdict: fetched.verdict }
      results.push(fetched.result)
    }

    return {
      kind: "verdict",
      verdict: {
        kind: "result",
        originalIndex: outbound.item.originalIndex,
        result: results,
      },
    }
  }

  /**
   * Resolve one RPC plan step to the call it sends. A fixed step is
   * already a descriptor; a function step builds one from the results
   * so far.
   *
   * A function that returns `undefined` — or throws, or returns a whole
   * new plan — is a package bug answered like an invalid builder: a
   * final domain error, no fetch for this step. `{ unservable }`
   * regroups the whole item (cap `"params"`, no runtime note), exactly
   * like the top-level builder returning it in `prepare()`.
   */
  private resolveRpcStep(
    step: RpcRequestStep,
    previousResults: readonly unknown[],
    outbound: OutboundItem,
  ):
    | { kind: "descriptor"; descriptor: RpcRequestDescriptor }
    | { kind: "done" }
    | { kind: "verdict"; verdict: ItemVerdict } {
    const invalid: ItemVerdict = {
      kind: "domain_error",
      originalIndex: outbound.item.originalIndex,
      error: invalidCanonicalParams(outbound.item.method),
    }
    if (typeof step !== "function") return { kind: "descriptor", descriptor: step }

    let built: RpcRequestResult
    try {
      built = step([...previousResults])
    } catch (error) {
      // A throwing step function is a package bug, like a throwing
      // builder in `prepare()`: answer invalid params rather than
      // taking down the batch.
      this.logMappingFailure(outbound.item.method, "buildRpcPlan", error)
      return { kind: "verdict", verdict: invalid }
    }

    // A step function ending its plan early (namespace.ts `RpcPlanDone`):
    // the caller stops the step loop and answers with the results so far.
    if (isRpcPlanDone(built)) {
      return { kind: "done" }
    }

    if (built === undefined || Array.isArray(built)) {
      // A step function returns ONE next call (or nothing, or
      // unservable): a whole plan here is a package bug, answered the
      // same way.
      if (Array.isArray(built)) {
        this.logMappingFailure(
          outbound.item.method,
          "buildRpcPlan",
          new Error("step function returned a plan"),
        )
      }
      return { kind: "verdict", verdict: invalid }
    }

    if ("unservable" in built) {
      return {
        kind: "verdict",
        verdict: {
          kind: "capability_mismatch",
          item: {
            originalIndex: outbound.item.originalIndex,
            method: outbound.item.method,
            cap: "params",
            providerError: unservableParams(outbound.item.method, built.unservable),
          },
        },
      }
    }

    return { kind: "descriptor", descriptor: built }
  }

  /**
   * One POST for one resolved RPC step, classified on its own: the
   * HTTP-level class first (`classifyResponse`), then the single
   * envelope through the provider-result matrix (`classifyBody`).
   *
   * A result continues the plan; a per-item verdict (domain error,
   * capability mismatch) ends the item; a key-level signal (rate
   * limit, sickness, bad config) aborts the whole attempt so the
   * group retries on the next key. A body with no verdict for the
   * item is not authoritative — the key is marked failed and the
   * attempt retries, exactly like a broken batch body in
   * `tryRpcItems`. Plan steps serve canonical reads, so a transport
   * failure is always a safe retry — there is no sendRaw ambiguity
   * to preserve here.
   */
  private async fetchRpcStep(
    key: KeyRef,
    group: Group,
    outbound: OutboundItem,
    step: RpcRequestDescriptor,
  ): Promise<
    | { kind: "result"; result: unknown }
    | { kind: "verdict"; verdict: ItemVerdict }
    | { kind: "retry"; reason: RetryReason }
  > {
    const { deps, observer } = this.options
    const { logger, now } = deps

    const response = await postJson({
      url: this.options.url(key.state.token),
      body: {
        jsonrpc: "2.0",
        id: outbound.item.id,
        method: step.method,
        params: step.params,
      },
      timeoutMs: this.options.timeoutMs ?? group.timeoutMs,
      now,
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      ...(this.options.headers === undefined
        ? {}
        : { headers: this.options.headers(key.state.token) }),
    })
    observer?.onLatency?.(this.instance, response.latencyMs)

    if (response.kind === "transport_error") {
      key.health.markFailure(now())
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
        // Drain the SHARED buckets first: every instance sees the limit
        // through its credit check. Park only this instance's health.
        const nowMs = now()
        key.state.drain(nowMs)
        const untilMs =
          responseClass.retryAfterMs !== undefined && responseClass.retryAfterMs > nowMs
            ? responseClass.retryAfterMs
            : key.state.readyAtCredits(1, nowMs)
        key.health.markRateLimited(untilMs)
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
        // 401/403 is the gateway rejecting the key, not the provider
        // being sick.
        key.health.markFailure(now(), "misconfigured", responseClass.status)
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
        // The body was not a JSON-RPC envelope, so no node ever
        // answered this call. Never log the body: a gateway error page
        // is not guaranteed to be free of secrets.
        key.health.markFailure(now(), "misconfigured", responseClass.status)
        observer?.onKeyAttempt?.(this.instance, key.label, "misconfigured")
        logger.warn("upstream rejected the call as misconfigured", {
          upstream: this.instance,
          apikey: key.label,
          status: responseClass.status,
        })
        return { kind: "retry", reason: "misconfigured" }
      }

      case "server_error": {
        key.health.markFailure(now())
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

    // Classification runs over the client-visible item, so a mismatch
    // is reported (and regrouped) under the canonical name while the
    // capsig table still sees the provider error verbatim.
    const classified = classifyBody(response.text, [outbound.item], {
      ...(this.options.matchCapability === undefined
        ? {}
        : { matchCapability: this.options.matchCapability }),
      ...(this.options.matchRateLimit === undefined
        ? {}
        : { matchRateLimit: this.options.matchRateLimit }),
      onCapabilityMismatch: (item, cap) => {
        observer?.onCapabilityMismatch?.(this.instance, item.method, cap)
        logger.warn("capability mismatch", {
          upstream: this.instance,
          method: item.method,
          cap,
        })
      },
    })

    const verdict = classified.verdicts[0]
    if (verdict === undefined) {
      // Broken or partial body: not authoritative. The attempt
      // retries on the next key, from step 1.
      key.health.markFailure(now())
      observer?.onKeyAttempt?.(this.instance, key.label, "bad_body")
      return { kind: "retry", reason: "server_error" }
    }
    if (verdict.kind === "rate_limited") {
      // The provider reported the limit inside a 200 body instead of
      // a whole-response 429: same parking as the 429 path above.
      const nowMs = now()
      key.state.drain(nowMs)
      key.health.markRateLimited(key.state.readyAtCredits(1, nowMs))
      observer?.onKeyAttempt?.(this.instance, key.label, "rate_limited")
      logger.warn("apikey rate limited", {
        upstream: this.instance,
        apikey: key.label,
      })
      return { kind: "retry", reason: "rate_limited" }
    }
    if (verdict.kind === "result") return { kind: "result", result: verdict.result }
    return { kind: "verdict", verdict }
  }

  /**
   * The JSON-RPC items of one attempt as one POST batch, mapped through the
   * full provider-result matrix. Returns the per-item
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
    | { kind: "stop"; outcome: ProviderOutcome }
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

    // Transport failures first: for sendRaw, whether the request reached the
    // node decides whether the broadcast state is known or ambiguous.
    if (response.kind === "transport_error") {
      if (nonIdempotent && response.reachedNode) {
        key.health.markFailure(now())
        observer?.onKeyAttempt?.(this.instance, key.label, "ambiguous")
        logger.warn("sendRaw ambiguous", {
          upstream: this.instance,
          apikey: key.label,
          reason: response.reason,
        })
        return { kind: "stop", outcome: { kind: "ambiguous" } }
      }
      key.health.markFailure(now())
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
        // Drain the SHARED buckets first: every instance sees the limit
        // through its credit check. Park only this instance's health.
        const nowMs = now()
        key.state.drain(nowMs)
        const untilMs =
          responseClass.retryAfterMs !== undefined && responseClass.retryAfterMs > nowMs
            ? responseClass.retryAfterMs
            : key.state.readyAtCredits(1, nowMs)
        key.health.markRateLimited(untilMs)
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
        key.health.markFailure(now(), "misconfigured", responseClass.status)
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
        key.health.markFailure(now(), "misconfigured", responseClass.status)
        if (nonIdempotent) {
          // We cannot prove the request never reached the node, so the sendRaw
          // contract still stops BOTH levels. The key keeps the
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
        key.health.markFailure(now())
        if (nonIdempotent) {
          // Timeout / reset / 5xx: we cannot know whether the tx reached the
          // node. Stop BOTH levels: the broadcast state is unknown, so the
          // transaction must never be re-sent.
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
        ...(this.options.matchRateLimit === undefined
          ? {}
          : { matchRateLimit: this.options.matchRateLimit }),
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

    // Per-item rate limits inside an answered batch: the limited
    // items were not answered, so they regroup like a capability
    // mismatch with cap "params" (a limit proves nothing about the
    // method, so no runtime note), while answered siblings keep
    // their verdicts. The key is parked exactly as on a
    // whole-response 429 — drain first, so every instance sharing
    // the bucket sees the limit through its credit check.
    let verdicts = classified.verdicts
    if (verdicts.some((verdict) => verdict.kind === "rate_limited")) {
      const nowMs = now()
      key.state.drain(nowMs)
      key.health.markRateLimited(key.state.readyAtCredits(1, nowMs))
      observer?.onKeyAttempt?.(this.instance, key.label, "rate_limited")
      logger.warn("apikey rate limited", {
        upstream: this.instance,
        apikey: key.label,
      })
      const methodByIndex = new Map(
        rpcSend.map((outbound) => [outbound.item.originalIndex, outbound.item.method]),
      )
      verdicts = verdicts.map((verdict) =>
        verdict.kind === "rate_limited"
          ? {
              kind: "capability_mismatch" as const,
              item: {
                originalIndex: verdict.originalIndex,
                method: methodByIndex.get(verdict.originalIndex) ?? "",
                cap: "params" as const,
                providerError: verdict.error,
              },
            }
          : verdict,
      )
    }

    if (verdicts.length === 0 || classified.missing.length > 0) {
      // Broken or partial body: not authoritative. READ → next key; sendRaw →
      // ambiguous, because we cannot tell whether the tx was accepted.
      key.health.markFailure(now())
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

    return { kind: "verdicts", verdicts }
  }

  /**
   * How verdicts combine into one outcome:
   *   - every item mismatched  → `unsupported` (regroup all)
   *   - some mismatched        → `success` + `unsupportedItems`
   *   - only node answers      → `domain_error` (final, no failover)
   *   - otherwise              → `success`
   *
   * Entries whose canonical params were invalid were answered before the fetch;
   * they are merged back here so the router sees one complete entry set for the
   * items it handed over. They are real node-style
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
  ): ProviderOutcome {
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
    // errors inside `entries` are already verbatim and stay untouched.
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

  /** Provider-level sick cooldown, exponential 1s → 60s. */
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
