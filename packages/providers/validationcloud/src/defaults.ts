import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults: one instance per chain, each on its own host with its
 * own key.
 *
 * Values are from live measurement (2026-12-11, seven rounds, 868 calls
 * against the production endpoints, one free-tier account):
 *
 *   - URL: `https://mainnet.<chain>.validationcloud.io/v1/<apikey>` — the
 *     key is a path segment after `/v1/`, not a query parameter or a
 *     header. The chain name in the host is the same as the Kiseki chain
 *     name for all five chains. Every chain has its own key: the same
 *     key list cannot be reused across chains, which is why this package
 *     takes its keys as a per-chain map instead of a list.
 *   - Methods: `eth_*` on all chains, minus four methods the free plan
 *     answers with -32601 on every chain (`eth_coinbase`, `eth_mining`,
 *     `eth_getUncleCountByNumber`, `txpool_status`). `trace_*` lives only
 *     on Ethereum and Base; BSC, Polygon and Optimism answer -32601.
 *     `debug_*` lives on all five chains. `txpool_content` lives only on
 *     Ethereum, BSC and Polygon; Base and Optimism answer -32601. The
 *     per-chain method lists below encode exactly that; the four
 *     universally rejected methods are the deny list.
 *   - Archive depths: Ethereum, BSC and Base are full archive for both
 *     logs and state. Polygon serves logs back to genesis but state only
 *     for the last 1,024 blocks exactly (1,024 passes, 1,025 fails), so
 *     its logs depth is full and its state depth is 1,024. Optimism
 *     serves neither logs nor state beyond a sliding window of about
 *     10,080 blocks (10,000 passes, 11,000 fails with a prune error), so
 *     both depths are a conservative 10,000.
 *   - Bucket: 120 requests per second per account, shared across all
 *     chains of the account. The documented team limit is one budget per
 *     team, and each chain has its own key, so the per-chain bucket spec
 *     below (capacity 120, refill 120/second) is declared once per chain
 *     and the package names one shared bucket group per account: the
 *     engine then meters a single 120-credit array for the whole account
 *     while each chain still sends with its own key. A second account is
 *     a second group with its own 120 credits.
 *     The bucket counts REQUESTS (capacity 120, refill 120/second), not
 *     compute units — the cost table prices every method at 1 for exactly
 *     this reason.
 *   - Batch: at most 120 items per request body (121 items are each
 *     answered -32077). The gateway currently sends one item per attempt,
 *     so a body above the cap is unreachable through it today; the cap is
 *     recorded here so a future batching router can read it. Splitting an
 *     over-cap body, and reclassifying a per-item -32077 as a rate limit
 *     instead of a final domain error, both wait until the gateway
 *     accepts client batches. The gap is not batch-only: a single item
 *     answered -32077 for the team request rate also surfaces as a final
 *     domain error today, because only an HTTP 429 takes the rate-limit
 *     path.
 *   - Wrong key: HTTP 401 with the plain-text body `invalid api key`,
 *     not a JSON-RPC envelope. The engine classifies any HTTP 401 as
 *     unauthorized before reading the body, so no matcher is needed for
 *     it here.
 *
 * Filter quirks, recorded so an operator is not surprised by them:
 *
 *   - BSC filters are unreliable: `eth_newFilter` returns an id, but the
 *     next poll often answers `filter not found` because each call can
 *     land on a different backend node while filter state lives only on
 *     the node that created it. The methods stay claimed (an id is
 *     returned), but do not build on BSC filters.
 *   - Polygon `eth_getFilterChanges` does not return backfill: the first
 *     poll returns only logs that appeared after the filter was created,
 *     while `eth_getFilterLogs` returns the full range. Base and Optimism
 *     behave the standard way (first poll returns the backfill).
 *   - A default `debug_traceBlockByNumber` (no tracer) fails on the
 *     reth-backed chains (Ethereum, Base, Optimism) when the response
 *     exceeds 160 MiB, and passes with `callTracer`. On BSC and Polygon
 *     it passes without a tracer but is very slow (tens of seconds on
 *     BSC, over a hundred on Polygon), while `callTracer` answers in
 *     about one to two seconds. No tracer is ever injected by this
 *     package: a request without one is forwarded as-is.
 */
/** Methods the free plan rejects on every chain, despite the `eth_*` wildcard. */
export const VALIDATIONCLOUD_EXCLUDED_METHODS: readonly string[] = [
  "eth_coinbase",
  "eth_mining",
  "eth_getUncleCountByNumber",
  "txpool_status",
]

/** The five chains this package serves. */
export const VALIDATIONCLOUD_CHAINS = ["ethereum", "bsc", "polygon", "base", "optimism"] as const

export type ValidationcloudChain = (typeof VALIDATIONCLOUD_CHAINS)[number]

const validationcloudChain = (
  chain: ValidationcloudChain,
  methods: string[],
  depths: { logsDepth: number | null; stateDepth: number | null },
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "validationcloud",
    url_template: `https://mainnet.${chain}.validationcloud.io/v1/{apikey}`,
    methods,
    excludedMethods: [...VALIDATIONCLOUD_EXCLUDED_METHODS],
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    buckets: [{ capacity: 120, refill_per_second: 120 }],
  },
]

const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }

export const defaults: ProviderDefaults = {
  package: "@kiseki/validationcloud",
  chains: {
    // trace_* and txpool_content live here.
    ethereum: validationcloudChain(
      "ethereum",
      ["eth_*", "net_*", "web3_*", "trace_*", "debug_*", "txpool_content"],
      FULL,
    ),
    // Full archive, but no trace_*.
    bsc: validationcloudChain(
      "bsc",
      ["eth_*", "net_*", "web3_*", "debug_*", "txpool_content"],
      FULL,
    ),
    // Logs back to genesis, state only the last 1,024 blocks; no trace_*.
    polygon: validationcloudChain(
      "polygon",
      ["eth_*", "net_*", "web3_*", "debug_*", "txpool_content"],
      { logsDepth: Number.POSITIVE_INFINITY, stateDepth: 1024 },
    ),
    // Full archive and trace_*, but no txpool_content.
    base: validationcloudChain(
      "base",
      ["eth_*", "net_*", "web3_*", "trace_*", "debug_*"],
      FULL,
    ),
    // Sliding ~10,080-block window for logs and state; no trace_*,
    // no txpool_content. Depths are a conservative 10,000.
    optimism: validationcloudChain(
      "optimism",
      ["eth_*", "net_*", "web3_*", "debug_*"],
      { logsDepth: 10_000, stateDepth: 10_000 },
    ),
  },
}
