/** createPoolAdapter: build a ProviderAdapter from a pool plus provider hooks. Split out of the old pool.ts. */

import type { CoreDeps, ProviderAdapter, ProviderInstanceConfig } from "../adapter.js"
import type { CostTable } from "../cost.js"
import type { CapabilityErrorMatcher } from "../capsig.js"
import type { RateLimitErrorMatcher } from "../result.js"
import type { MethodLimitProfile } from "../limits.js"
import type { MethodTranslation } from "../canonical/namespace.js"
import { buildLayeredCostResolver } from "../cost.js"
import { coveredCanonicalMethods } from "../canonical/namespace.js"
import { ApikeyPool } from "./pool.js"
import type { PoolObserver } from "./types.js"

export type AdapterHooks = {
  matchCapability?: CapabilityErrorMatcher
  /** Provider hook for per-item rate-limit errors inside a 200 body. */
  matchRateLimit?: RateLimitErrorMatcher
  /**
   * Provider default cost table. It is the OUTERMOST layer: an instance's config
   * `costs:` overrides it, and only then do the global `defaults.costs` apply.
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
  /**
   * Method limit profiles declared by this provider (limits.ts). The
   * planner and dispatcher read them generically; the engine never
   * branches on a provider name.
   */
  limits?: readonly MethodLimitProfile[]
}

/**
 * Build an `ProviderAdapter` from a pool plus the provider's thin hooks.
 * Provider packages call this; the pool engine itself stays provider-agnostic.
 */
export const createPoolAdapter = (
  cfg: ProviderInstanceConfig,
  deps: CoreDeps,
  hooks: AdapterHooks = {},
): ProviderAdapter => {
  // Cost precedence: instance override ?? provider default ?? global default ?? 1.
  const costFor = buildLayeredCostResolver([cfg.costs, hooks.costs, deps.globalCosts])
  const countsBatchAsOne =
    cfg.counts_batch_as_one_request ?? hooks.countsBatchAsOne ?? false
  // A provider hook wins for its own instance; the process-wide seam is the
  // fallback, so level-2 attempts stay observable.
  const observer = hooks.observer ?? deps.poolObserver

  const pool = new ApikeyPool({
    instance: cfg.name,
    provider: cfg.provider,
    keys: cfg.apikeys.map((key) => ({
      token: key.token,
      label: key.label,
      buckets: key.buckets,
      ...(key.sharedBucket === undefined ? {} : { sharedBucket: key.sharedBucket }),
    })),
    url: (token) => cfg.url_template.replaceAll("{apikey}", token),
    costFor,
    ...(hooks.matchCapability === undefined
      ? {}
      : { matchCapability: hooks.matchCapability }),
    ...(hooks.matchRateLimit === undefined
      ? {}
      : { matchRateLimit: hooks.matchRateLimit }),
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
    capability: () => ({
      methods,
      ...(cfg.excludedMethods === undefined ? {} : { excludedMethods: [...cfg.excludedMethods] }),
      logsDepth: cfg.logsDepth,
      stateDepth: cfg.stateDepth,
    }),
    limits: () => hooks.limits ?? [],
    weight: () => pool.weight(),
    earliestReadyAt: () => pool.earliestReadyAt(),
    misconfigured: () => pool.misconfigured(),
    attempt: (group, ctx) => pool.attempt(group, ctx),
  }
}
