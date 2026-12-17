/** Pool option/hook types, split out of the old 1,223-line pool.ts. */

import type { CoreDeps } from "../adapter.js"
import { ApiKeyState, KeyHealthState } from "../bucket.js"
import type { BucketSpec } from "../bucket.js"
import type { CostResolver } from "../cost.js"
import type { CapabilityCap, CapabilityErrorMatcher } from "../capsig.js"
import type { RateLimitErrorMatcher } from "../result.js"
import type {
  HttpRequestDescriptor,
  HttpRequestStep,
  MethodTranslation,
  RpcRequestDescriptor,
  RpcRequestStep,
} from "../canonical/namespace.js"
import type { GroupItem } from "../types/group.js"
import type { Entry, UnsupportedItem, ProviderOutcome } from "../types/outcome.js"

export type PoolKey = {
  token: string
  label: string
  buckets: BucketSpec[]
  /**
   * Optional shared bucket group name: keys that declare the same name
   * within one provider share one bucket array (one metered budget),
   * while each key keeps its own token. Omit it for a private budget.
   */
  sharedBucket?: string
}

/** Observability hooks. The concrete metrics live in the embedding app. */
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
  /** Provider signature hook layered over the generic table. */
  matchCapability?: CapabilityErrorMatcher
  /** Provider hook for per-item rate-limit errors inside a 200 body. */
  matchRateLimit?: RateLimitErrorMatcher
  /** Providers billing per HTTP call instead of per item: the quota charge is the single most expensive item, not the sum. */
  countsBatchAsOne?: boolean
  /** Provider quirks: extra headers per token. */
  headers?(token: string): Record<string, string>
  /** Per-instance timeout override; wins over the classifier value. */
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
export type RetryReason = "rate_limited" | "server_error" | "misconfigured"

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
   * produced (relative path + query), or the sequential-GET plan it produced
   * (a list of steps, fixed or built from earlier step bodies). Absent = send
   * via the JSON-RPC batch.
   */
  http?: HttpRequestDescriptor | HttpRequestStep[]
  /**
   * Present for a JSON-RPC plan translation: the call `buildRpcPlan`
   * produced, or the sequential-call plan it produced (a list of steps,
   * fixed or built from earlier step results). The item is sent as its
   * own sequence of single-object POSTs, never folded into the batch.
   */
  rpcPlan?: RpcRequestDescriptor | RpcRequestStep[]
  /**
   * Method names this item is charged for, when one name is not enough:
   * an RPC plan charges every step (a fixed step under its own method
   * name, a function step under the translation's upstream name, since
   * its method is only known once earlier results arrive). Absent = the
   * single `method` above.
   */
  costNames?: string[]
}

/** A group split into "what to send" and "what was answered locally". */
export type PreparedGroup = {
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

export type KeyAttempt =
  | { stop: true; outcome: ProviderOutcome }
  | { stop: false; reason: RetryReason }

export type KeyRef = {
  /** Shared credit state for (provider, token) — one object per identity. */
  state: ApiKeyState
  /** Health of THIS (pool instance, key) pair — never shared across instances. */
  health: KeyHealthState
  label: string
}

