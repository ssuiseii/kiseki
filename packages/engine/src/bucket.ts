/**
 * Token buckets and the identity-keyed registry that owns them.
 *
 * One apikey = one set of buckets, keyed by `(provider, token)`
 * and SHARED across every chain instance that references the same token.
 * Refill is continuous and lazy — computed on read, no timers.
 *
 * Keys that declare the same shared bucket group name share ONE bucket
 * array within a provider, even though each key keeps its own token:
 * the group is the unit the upstream meters (one account, one limit),
 * the token is only how a request is addressed. Only the CREDITS are
 * shared. Health (cooldowns: misconfigured / unhealthy /
 * rate_limited) is per pool instance — see `KeyHealthState` below. A 403 on
 * one chain is evidence about that chain's instance (e.g. the key is not
 * allowed for that blockchain), not about the key everywhere: sharing the
 * diagnosis let one chain's rejection park every chain that uses the same
 * key (Ankr Optimism 403, measured 2026-12-10). The one shared consequence
 * of a 429 stays intact: `drain()` empties the shared buckets, so every
 * instance sees the limit through its credit check even though the
 * `rate_limited` cooldown label is per-instance.
 */

export type BucketSpec = {
  capacity: number
  /** Credits regained per second. Must be > 0. */
  refill_per_second: number
}

export type Bucket = {
  capacity: number
  refillPerSecond: number
  /** Credits as of `lastRefillMs`; may go negative after an over-deduction. */
  credits: number
  lastRefillMs: number
}

/**
 * Why a key is cooling down. The last writer explains the running cooldown: a
 * `cooldownUntilMs` only ever grows, so the label always describes the longest
 * cooldown in effect (see `markFailure` / `markRateLimited`).
 */
export type CooldownReason = "misconfigured" | "unhealthy" | "rate_limited"

export type KeyHealth = {
  /** Epoch ms until which this key must not be used. */
  cooldownUntilMs: number
  /** Consecutive 5xx/timeout failures, drives the exponential cooldown. */
  consecutiveFailures: number
  /** Reason for the cooldown in effect; undefined when the key is not cooling down. */
  cooldownReason?: CooldownReason
  /** HTTP status of the last rejection when `cooldownReason` is `misconfigured`. */
  misconfiguredStatus?: number
}

/**
 * Identity key for `(provider, token)`.
 *
 * Length-prefixed rather than separator-joined: a token containing the separator
 * could otherwise collide with a different `(provider, token)` split (e.g.
 * provider `a`, token `b\0c` vs provider `a\0b`, token `c`).
 */
export const identityKey = (provider: string, token: string): string =>
  `${provider.length}:${provider}:${token.length}:${token}`

/**
 * Identity key for `(provider, shared bucket group name)`.
 *
 * Length-prefixed for the same reason as `identityKey`: a group name
 * containing the separator must not collide with a different
 * `(provider, group)` split. The group name is scoped to its provider,
 * so the same name under another provider is a different budget.
 */
export const sharedBucketKey = (provider: string, sharedBucket: string): string =>
  `${provider.length}:${provider}:${sharedBucket.length}:${sharedBucket}`

const makeBuckets = (specs: readonly BucketSpec[], nowMs: number): Bucket[] =>
  specs.map((spec) => ({
    capacity: spec.capacity,
    refillPerSecond: spec.refill_per_second,
    credits: spec.capacity, // restart = full bucket
    lastRefillMs: nowMs,
  }))

/**
 * Bring a live bucket array in line with a spec, mutating the array in
 * place — never replacing it — so every state that holds the array sees
 * the change at once.
 *
 * Same bucket count: capacity and refill are updated per bucket and
 * credits are kept, clamped to the new capacity. A different count:
 * the dimensions no longer line up, so the array is emptied and rebuilt
 * from the spec at full credits.
 *
 * When two members of one shared group declare different specs, the
 * latest declaration wins for the whole group: the caller syncs the
 * shared array on every registration, so the last writer's spec is the
 * one every member meters against.
 */
const syncBucketsInPlace = (
  buckets: Bucket[],
  specs: readonly BucketSpec[],
  nowMs: number,
): void => {
  if (buckets.length !== specs.length) {
    buckets.length = 0
    buckets.push(...makeBuckets(specs, nowMs))
    return
  }
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!
    const bucket = buckets[i]!
    refillInto(bucket, nowMs)
    bucket.capacity = spec.capacity
    bucket.refillPerSecond = spec.refill_per_second
    if (bucket.credits > bucket.capacity) bucket.credits = bucket.capacity
  }
}

/**
 * Float dust tolerance for credit comparisons. Refill is continuous
 * (`elapsedSeconds * refillPerSecond`), so a bucket that has refilled
 * to exactly a cost boundary can land a hair below it in floating
 * point (0.9999999999999971 credits against a cost of 1, measured
 * live with a 2.5/second refill). Without tolerance,
 * `readyAtCredits` reports "ready now" (the deficit rounds to a
 * zero wait) while `canAffordCredits` refuses — a dispatcher that
 * trusts the readiness answer sends the attempt, the pool answers
 * rate-limited, and a sole-provider request fails instead of
 * waiting a millisecond for refill. A deficit within this
 * tolerance is dust, not debt: the bucket affords the cost, and
 * the deduction lands within dust of zero.
 */
const CREDIT_EPSILON = 1e-9

const refillInto = (bucket: Bucket, nowMs: number): void => {
  if (nowMs <= bucket.lastRefillMs) return
  const elapsedSeconds = (nowMs - bucket.lastRefillMs) / 1000
  bucket.credits = Math.min(
    bucket.capacity,
    bucket.credits + elapsedSeconds * bucket.refillPerSecond,
  )
  bucket.lastRefillMs = nowMs
}

/**
 * One apikey's live quota state. Shared by every chain instance that
 * references the identity, so `deduct` is visible everywhere at once.
 * Credits only — health lives per pool instance (`KeyHealthState`).
 *
 * The `buckets` array itself may be shared with other states of the same
 * group: each state keeps its own token, but all states of a group hold
 * the same array reference, so a deduction through one state is visible
 * through the others. Pass a shared array to share it; omit it for a
 * private array built from `specs`.
 */
export class ApiKeyState {
  readonly provider: string
  readonly token: string
  readonly buckets: Bucket[]

  constructor(
    provider: string,
    token: string,
    specs: readonly BucketSpec[],
    nowMs: number,
    buckets?: Bucket[],
  ) {
    this.provider = provider
    this.token = token
    this.buckets = buckets ?? makeBuckets(specs, nowMs)
  }

  /** Current credits of every bucket, refilled lazily up to `nowMs`. */
  credits(nowMs: number): number[] {
    for (const bucket of this.buckets) refillInto(bucket, nowMs)
    return this.buckets.map((bucket) => bucket.credits)
  }

  /**
   * `headroom = min over buckets(credits / capacity)`, in [0,1].
   * A key with no buckets configured is treated as unconstrained (headroom 1).
   */
  headroom(nowMs: number): number {
    if (this.buckets.length === 0) return 1
    let min = 1
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      const fraction = bucket.capacity > 0 ? bucket.credits / bucket.capacity : 0
      if (fraction < min) min = fraction
    }
    return min < 0 ? 0 : min
  }

  /** Can the CREDIT side serve `cost` right now? All buckets must afford it. Health (cooldown) is checked separately, per instance. */
  canAffordCredits(cost: number, nowMs: number): boolean {
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      if (bucket.credits + CREDIT_EPSILON < cost) return false
    }
    return true
  }

  /**
   * Deduct `cost` from EVERY bucket, synchronously, before the fetch.
   * No refund, ever.
   */
  deduct(cost: number, nowMs: number): void {
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      bucket.credits -= cost
    }
  }

  /**
   * Empty every bucket: a 429 drains the key to zero.
   * Shared, so a rate limit seen on one chain blocks the others through
   * their credit check even though the cooldown label is per-instance.
   */
  drain(nowMs: number): void {
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      bucket.credits = 0
    }
  }

  /**
   * Epoch ms at which the CREDIT side could serve `cost` again:
   * `now + max_b((cost - credits_b) / refill_b)`.
   * Infinity when a bucket can never afford the cost (cost > capacity).
   * The health cooldown is added by the caller, per instance.
   */
  readyAtCredits(cost: number, nowMs: number): number {
    let waitMs = 0
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      const deficit = cost - bucket.credits
      if (deficit <= CREDIT_EPSILON) continue
      // A bucket can never exceed its capacity, so a cost above capacity is
      // unreachable no matter how long we wait.
      if (bucket.refillPerSecond <= 0 || cost > bucket.capacity) {
        return Number.POSITIVE_INFINITY
      }
      const bucketWaitMs = (deficit / bucket.refillPerSecond) * 1000
      if (bucketWaitMs > waitMs) waitMs = bucketWaitMs
    }
    return nowMs + waitMs
  }
}

/**
 * One (pool instance, apikey) pair's live health state. Owned by the pool,
 * never shared: the evidence for a cooldown always comes from this
 * instance's own calls, so a diagnosis formed on one chain must not leak
 * onto another (a 403 for "key not allowed for this blockchain" is a
 * per-chain fact, not a broken key). A fresh pool starts healthy; a config
 * reload creates a new pool, so no explicit clear-on-reload is needed.
 *
 * Credits stay shared (`ApiKeyState`) — that is the only thing the upstream
 * meters per key. The one place the two meet is a 429: the pool drains the
 * shared buckets (see `ApiKeyState.drain`) and parks only its own health
 * here, so the other instances still see the limit through their credit
 * check.
 */
export class KeyHealthState {
  readonly health: KeyHealth

  constructor() {
    this.health = { cooldownUntilMs: 0, consecutiveFailures: 0 }
  }

  cooldownRemainingMs(nowMs: number): number {
    return Math.max(0, this.health.cooldownUntilMs - nowMs)
  }

  /**
   * The reason this instance's key is cooling down right now, or undefined
   * when it is ready.
   *
   * A stale label without a cooldown is ignored on purpose: the cooldown is the
   * condition, the label only names it.
   */
  activeCooldownReason(nowMs: number): CooldownReason | undefined {
    if (this.cooldownRemainingMs(nowMs) <= 0) return undefined
    return this.health.cooldownReason
  }

  /** HTTP status of the last config-style rejection, while that reason is active. */
  misconfiguredHttpStatus(nowMs: number): number | undefined {
    if (this.activeCooldownReason(nowMs) !== "misconfigured") return undefined
    return this.health.misconfiguredStatus
  }

  /** Epoch ms at which this instance's key is servable again (health side only). */
  readyAtMs(nowMs: number): number {
    return Math.max(nowMs, this.health.cooldownUntilMs)
  }

  /** Success resets the failure streak. */
  markSuccess(): void {
    this.health.consecutiveFailures = 0
    // A key that just served is no longer a problem key, so its cooldown label
    // and status must not outlive the streak that produced them.
    delete this.health.cooldownReason
    delete this.health.misconfiguredStatus
  }

  /**
   * 429: park this instance's key until `untilMs` — this
   * is a limit, not sickness, so the cooldown is not exponential. The
   * caller drains the shared buckets first and passes the refill-based
   * estimate (or the upstream's Retry-After) as `untilMs`.
   */
  markRateLimited(untilMs: number): void {
    this.health.cooldownUntilMs = Math.max(this.health.cooldownUntilMs, untilMs)
    // A 429 is a statement about the limit, not about the configuration, so it
    // relabels the cooldown it extends.
    this.health.cooldownReason = "rate_limited"
    delete this.health.misconfiguredStatus
  }

  /**
   * 5xx / timeout / connection failure: exponential cooldown
   * `1s → 2s → … cap 60s`.
   *
   * `misconfigured` uses the same ladder but names a different cause: the key
   * (or the URL it was called with) was rejected, which is a configuration
   * problem rather than a health problem. `status` is the HTTP status of that
   * rejection, kept so the router can report it to the client.
   */
  markFailure(
    nowMs: number,
    reason: "unhealthy" | "misconfigured" = "unhealthy",
    status?: number,
  ): void {
    this.health.consecutiveFailures += 1
    const backoffMs = Math.min(
      60_000,
      1000 * 2 ** (this.health.consecutiveFailures - 1),
    )
    this.health.cooldownUntilMs = Math.max(
      this.health.cooldownUntilMs,
      nowMs + backoffMs,
    )
    this.health.cooldownReason = reason
    if (reason === "misconfigured" && status !== undefined) {
      this.health.misconfiguredStatus = status
    } else {
      delete this.health.misconfiguredStatus
    }
  }

  /**
   * Drop a `misconfigured` diagnosis and its cooldown, leaving every other
   * reason untouched.
   */
  clearMisconfigured(): boolean {
    if (this.health.cooldownReason !== "misconfigured") return false
    this.health.cooldownUntilMs = 0
    this.health.consecutiveFailures = 0
    delete this.health.cooldownReason
    delete this.health.misconfiguredStatus
    return true
  }
}

/**
 * Identity-keyed store of `ApiKeyState`. One object per `(provider, token)` for
 * the whole process.
 *
 * The registry owns two maps. `states` is keyed by `(provider, token)`:
 * every state stores its own token, because the pool builds the request
 * URL and headers from `state.token` — sharing one state across
 * different tokens would send one chain's request with another chain's
 * token. `sharedBuckets` is keyed by `(provider, shared bucket group
 * name)`: all states of one group hold the same `Bucket[]` array, so
 * only the credits are shared.
 */
export class BucketRegistry {
  private readonly states = new Map<string, ApiKeyState>()
  private readonly sharedBuckets = new Map<string, Bucket[]>()
  /** Group name each identity registered with; `undefined` = no group. */
  private readonly groups = new Map<string, string | undefined>()
  private readonly now: () => number

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  /**
   * Fetch-or-create the shared state for `(provider, token)`.
   *
   * On config reload the same identity keeps its credits. If the
   * bucket spec changed, capacity/refill are updated in place and credits are
   * clamped to the new capacity; if the NUMBER of buckets changed, buckets are
   * rebuilt in place (credits reset to capacity) because the dimensions no
   * longer line up — the array reference never changes, so no state is left
   * deducting from a stale array. Health is not kept here at all (per pool
   * instance), so a reload — which creates new pools — starts healthy by
   * construction.
   *
   * A token may only ever belong to one group: registering it under a
   * different group name — or moving it between a group and no group —
   * throws, naming the provider and both group names but never the token
   * value. A group name under a different provider is a different group.
   */
  get(
    provider: string,
    token: string,
    specs: readonly BucketSpec[],
    sharedBucket?: string,
  ): ApiKeyState {
    const key = identityKey(provider, token)
    const existing = this.states.get(key)
    if (existing !== undefined) {
      const registeredGroup = this.groups.get(key)
      if (registeredGroup !== sharedBucket) {
        throw new Error(
          `bucket registry: provider "${provider}" already registered in ${describeGroup(registeredGroup)} but was requested in ${describeGroup(sharedBucket)}`,
        )
      }
      syncBucketsInPlace(existing.buckets, specs, this.now())
      return existing
    }

    if (sharedBucket === undefined) {
      const created = new ApiKeyState(provider, token, specs, this.now())
      this.states.set(key, created)
      this.groups.set(key, undefined)
      return created
    }

    const groupKey = sharedBucketKey(provider, sharedBucket)
    let shared = this.sharedBuckets.get(groupKey)
    if (shared === undefined) {
      shared = makeBuckets(specs, this.now())
      this.sharedBuckets.set(groupKey, shared)
    } else {
      // Last declaration wins for the whole group.
      syncBucketsInPlace(shared, specs, this.now())
    }
    const created = new ApiKeyState(provider, token, specs, this.now(), shared)
    this.states.set(key, created)
    this.groups.set(key, sharedBucket)
    return created
  }

  /**
   * Read-only lookup. Unlike `get`, this never creates or rebuilds anything, so
   * a caller that only wants to inspect state cannot accidentally reset buckets
   * by passing a different spec.
   */
  peek(provider: string, token: string): ApiKeyState | undefined {
    return this.states.get(identityKey(provider, token))
  }

  /**
   * Drop identities no longer referenced by the config: an apikey removed
   * from the config has its buckets discarded. A shared array is dropped
   * only when its whole group is gone: as long as one member of the group
   * survives, the array — and its remaining credits — survive with it.
   */
  retain(identities: Iterable<{ provider: string; token: string }>): void {
    const keep = new Set<string>()
    for (const identity of identities) {
      keep.add(identityKey(identity.provider, identity.token))
    }
    const survivingGroups = new Set<string>()
    for (const [key, state] of this.states) {
      if (!keep.has(key)) continue
      const group = this.groups.get(key)
      if (group !== undefined) survivingGroups.add(sharedBucketKey(state.provider, group))
    }
    for (const key of [...this.states.keys()]) {
      if (!keep.has(key)) {
        this.states.delete(key)
        this.groups.delete(key)
      }
    }
    for (const groupKey of [...this.sharedBuckets.keys()]) {
      if (!survivingGroups.has(groupKey)) this.sharedBuckets.delete(groupKey)
    }
  }

  /** Snapshot for metrics / debugging. Never exposes tokens beyond their identity. */
  all(): ApiKeyState[] {
    return [...this.states.values()]
  }

  get size(): number {
    return this.states.size
  }
}

/** How a group name reads in an error: quoted when named, plain when absent. */
const describeGroup = (group: string | undefined): string =>
  group === undefined ? "no shared bucket group" : `shared bucket group "${group}"`
