/**
 * Public surface of `@kiseki/engine`.
 *
 * Everything a provider package or the gateway may rely on. Internal helpers
 * that are not exported here are free to change. Ported from the Bun repo's
 * Ported from the Bun repo's engine package (read-only reference); the
 * `Upstream*` type names are now `Provider*`, and the 1,223-line pool.ts
 * is split into `pool/`.
 */

export type {
  JsonRpcError,
  JsonRpcFailure,
  JsonRpcId,
  JsonRpcRequest,
  JsonRpcResult,
  JsonRpcSuccess,
} from "./types/jsonrpc.js"
export { isJsonRpcError } from "./types/jsonrpc.js"

export type { Logger, LogFields } from "./types/logger.js"
export { silentLogger } from "./types/logger.js"

export type { AttemptCtx, Group, GroupItem } from "./types/group.js"

export type { Entry, UnsupportedItem, ProviderOutcome } from "./types/outcome.js"

export type {
  ApiKeyConfig,
  AdapterFactory,
  Capability,
  CoreDeps,
  MisconfiguredState,
  ProviderAdapter,
  ProviderInstanceConfig,
} from "./adapter.js"

export type {
  CanonicalBlockOrderedItem,
  CanonicalMethod,
  CanonicalParamsOf,
  CanonicalResultOf,
  HttpRequestDescriptor,
  HttpRequestResult,
  HttpRequestStep,
  MethodTranslation,
  RpcPlanDone,
  RpcRequestDescriptor,
  RpcRequestResult,
  RpcRequestStep,
  NamespaceHooks,
  TokenAmount,
  UnservableRequest,
} from "./canonical/namespace.js"
export {
  CANONICAL_METHODS,
  ERROR_INTERNAL,
  ERROR_INVALID_PARAMS,
  PRICE_NOT_AVAILABLE_REASON,
  CanonicalDomainError,
  canonicalAddress,
  canonicalHexQuantity,
  canonicalMappingFailed,
  canonicalSchemas,
  canonicalTransportUnsupported,
  canonicalValueRaw,
  compareCanonicalNewestFirst,
  coveredCanonicalMethods,
  invalidCanonicalParams,
  isCanonicalDomainError,
  isCanonicalMethod,
  isUnservableRequest,
  parseCanonicalParams,
  parseCanonicalResult,
  priceNotAvailable,
  sortCanonicalNewestFirst,
  tokenAmountFromRaw,
  tokenAmountSchema,
  unservableParams,
  unservableRequest,
} from "./canonical/namespace.js"

export { ProviderAdapterRegistry } from "./adapter-registry.js"
export type { DefaultsIndex } from "./adapter-registry.js"

export { ProviderRegistry } from "./provider-registry.js"
export { KisekiEngine } from "./service.js"

export type { ArchiveDepth, LimitErrorMatcher, LimitKind, MethodLimitProfile } from "./limits.js"
export {
  DEFAULT_UNMEASURED_DEPTH,
  isDepthEligible,
  limitKindFor,
  matchGenericLimitError,
} from "./limits.js"

export type { DensitySample } from "./density.js"
export { DensityHistory, filterFingerprint } from "./density.js"

export type { LatencyKey } from "./latency.js"
export { LATENCY_BACKOFF_MS, LatencyTracker, SLOW_LATENCY_MULTIPLE } from "./latency.js"

export type { LogChunk, PlanGetLogsInput, PlanGetLogsResult } from "./planner.js"
export {
  DEFAULT_INITIAL_CHUNK_BLOCKS,
  DENSITY_SAFETY_FACTOR,
  MAX_CHUNK_BLOCKS,
  UNKNOWN_RANGE_LIMIT_CHUNK_CAP,
  chunkWidthFor,
  planGetLogs,
} from "./planner.js"

export { mergeLogs, mergeLogsChecked } from "./merger.js"
export type { LogEntry, MergeLogsResult } from "./merger.js"

export {
  DEFAULT_MAX_BLOCKS,
  DEFAULT_UNFILTERED_MAX_BLOCKS,
  FILTERED_MAX_BLOCKS,
  UNFILTERED_MAX_BLOCKS,
  dispatchGetLogs,
  isFiltered,
  maxBlocksFor,
} from "./dispatcher.js"
export type { ChunkCandidate, DispatchGetLogsOptions, DispatchGetLogsResult } from "./dispatcher.js"
export type { EngineConfig } from "./service.js"
export type { ProviderRegistration, RegisteredApikey, RegisteredProvider } from "./provider-registry.js"

export type { ProviderDefaults, ProviderInstanceDefaults } from "./defaults.js"

export type { Bucket, BucketSpec, CooldownReason, KeyHealth } from "./bucket.js"
export { ApiKeyState, BucketRegistry, KeyHealthState, identityKey, sharedBucketKey } from "./bucket.js"

export type { CapabilityCap, CapabilityErrorMatcher } from "./capsig.js"
export type { RateLimitErrorMatcher } from "./result.js"
export {
  RuntimeNotes,
  composeMatchers,
  isMethodNotFound,
  matchCapabilityError,
} from "./capsig.js"

export type { CostResolver, CostTable } from "./cost.js"
export { buildCostResolver, buildLayeredCostResolver, lookupCost } from "./cost.js"

export type {
  GetOptions,
  HttpResult,
  PostJsonFailure,
  PostJsonOk,
  PostJsonOptions,
  PostJsonResult,
} from "./http.js"
export { getText, postJson } from "./http.js"

export type {
  ClassifiedBody,
  ClassifyBodyOptions,
  ClassifyRestOptions,
  ItemVerdict,
  ResponseClass,
  RestVerdict,
} from "./result.js"
export {
  classifyBody,
  classifyResponse,
  classifyRest,
  parseRetryAfter,
  verdictToEntry,
} from "./result.js"

export type { AdapterHooks, ApikeyPoolOptions, OutboundItem, PoolKey, PoolObserver } from "./pool/index.js"
export { ApikeyPool, buildBody, createPoolAdapter } from "./pool/index.js"

export type { ArchiveNeed } from "./methods.js"
export {
  capabilityCovers,
  isValidMethodPattern,
  matchesMethodPattern,
  patternsOverlap,
  supportsMethod,
} from "./methods.js"
