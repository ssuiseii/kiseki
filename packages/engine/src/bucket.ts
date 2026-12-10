/**
 * Token buckets and the identity-keyed registry that owns them.
 *
 * design.md §5: one apikey = one set of buckets, keyed by `(provider, token)`
 * and SHARED across every chain instance that references the same token
 * (decision #24). Refill is continuous and lazy — computed on read, no timers
 * (design.md §5.2).
 *
 * Only the CREDITS are shared. Health (cooldowns: misconfigured / unhealthy /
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
  /** Credits regained per second. Must be > 0 (design.md §15.1 rule 2). */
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
  /** Consecutive 5xx/timeout failures, drives exponential cooldown (§13). */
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
 */
export class ApiKeyState {
  readonly provider: string
  readonly token: string
  readonly buckets: Bucket[]

  constructor(provider: string, token: string, specs: readonly BucketSpec[], nowMs: number) {
    this.provider = provider
    this.token = token
    this.buckets = specs.map((spec) => ({
      capacity: spec.capacity,
      refillPerSecond: spec.refill_per_second,
      credits: spec.capacity, // restart = full bucket (design.md §5.6)
      lastRefillMs: nowMs,
    }))
  }

  /** Current credits of every bucket, refilled lazily up to `nowMs`. */
  credits(nowMs: number): number[] {
    for (const bucket of this.buckets) refillInto(bucket, nowMs)
    return this.buckets.map((bucket) => bucket.credits)
  }

  /**
   * design.md §6.2: `headroom = min over buckets(credits / capacity)`, in [0,1].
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

  /** Can the CREDIT side serve `cost` right now? All buckets must afford it (§5.5 rule 5). Health (cooldown) is checked separately, per instance. */
  canAffordCredits(cost: number, nowMs: number): boolean {
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      if (bucket.credits < cost) return false
    }
    return true
  }

  /**
   * Deduct `cost` from EVERY bucket, synchronously, before the fetch
   * (design.md §5.5 rules 1 & 3). No refund, ever (rule 4).
   */
  deduct(cost: number, nowMs: number): void {
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      bucket.credits -= cost
    }
  }

  /**
   * Empty every bucket (design.md §11.2: a 429 drains the key to zero).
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
   * Epoch ms at which the CREDIT side could serve `cost` again (design.md §12.2):
   * `now + max_b((cost - credits_b) / refill_b)`.
   * Infinity when a bucket can never afford the cost (cost > capacity).
   * The health cooldown is added by the caller, per instance.
   */
  readyAtCredits(cost: number, nowMs: number): number {
    let waitMs = 0
    for (const bucket of this.buckets) {
      refillInto(bucket, nowMs)
      const deficit = cost - bucket.credits
      if (deficit <= 0) continue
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

  /** Success resets the failure streak (design.md §13). */
  markSuccess(): void {
    this.health.consecutiveFailures = 0
    // A key that just served is no longer a problem key, so its cooldown label
    // and status must not outlive the streak that produced them.
    delete this.health.cooldownReason
    delete this.health.misconfiguredStatus
  }

  /**
   * 429: park this instance's key until `untilMs` (design.md §11.2) — this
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
   * `1s → 2s → … cap 60s` (design.md §13).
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
 * the whole process (design.md §5.4).
 */
export class BucketRegistry {
  private readonly states = new Map<string, ApiKeyState>()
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
   * rebuilt (credits reset to capacity) because the dimensions no longer line up.
   * Health is not kept here at all (per pool instance), so a reload — which
   * creates new pools — starts healthy by construction.
   */
  get(
    provider: string,
    token: string,
    specs: readonly BucketSpec[],
  ): ApiKeyState {
    const key = identityKey(provider, token)
    const existing = this.states.get(key)
    if (existing === undefined) {
      const created = new ApiKeyState(provider, token, specs, this.now())
      this.states.set(key, created)
      return created
    }

    if (existing.buckets.length !== specs.length) {
      const rebuilt = new ApiKeyState(provider, token, specs, this.now())
      this.states.set(key, rebuilt)
      return rebuilt
    }

    const nowMs = this.now()
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!
      const bucket = existing.buckets[i]!
      refillInto(bucket, nowMs)
      bucket.capacity = spec.capacity
      bucket.refillPerSecond = spec.refill_per_second
      if (bucket.credits > bucket.capacity) bucket.credits = bucket.capacity
    }
    return existing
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
   * Drop identities no longer referenced by the config (design.md §19:
   * "apikey yang dihapus dari config → bucket-nya dibuang").
   */
  retain(identities: Iterable<{ provider: string; token: string }>): void {
    const keep = new Set<string>()
    for (const identity of identities) {
      keep.add(identityKey(identity.provider, identity.token))
    }
    for (const key of [...this.states.keys()]) {
      if (!keep.has(key)) this.states.delete(key)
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
