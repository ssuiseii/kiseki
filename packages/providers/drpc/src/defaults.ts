import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults for the simplified form: one instance per chain, all
 * on the same load-balanced host.
 *
 * Values are from the dRPC measurement (notes/research-notes/drpc-provider.md,
 * 2026-12-09, 182 probes, one free-tier account):
 *
 *   - URL: `https://lb.drpc.live/<chain>/<apikey>` — the key is a path
 *     segment, not a query parameter or a Bearer header.
 *   - Methods: `eth_*` (measured), `trace_*` (`trace_transaction`,
 *     `trace_block`, `trace_filter` all live on the free tier despite the
 *     docs marking them paid-only), and `debug_traceTransaction` (live when
 *     the client supplies a `tracer` param). `txpool_*` and the filter
 *     methods are gated on the free plan, so they are not claimed.
 *   - Archive depths (Topic 2): Ethereum and Optimism are full archive;
 *     BSC is not (state only ~10k–20k blocks back, and the error shape
 *     is backend-dependent), so the BSC instance declares a
 *     conservative 10,000-block depth for both logs and state (logs
 *     not yet measured separately).
 *   - Methods: `eth_*` minus the gated filter methods and `txpool_*`
 *     (Topic 3 `excludedMethods` — free plan answers code 35 for them).
 *   - Bucket: 500 CU/s (docs: 25 RPS × 20 CU per priced call). Conservative
 *     in one direction only: intermittent HTTP 429s were measured at ~2
 *     req/s sequential on BSC, far below the docs limit, so the bucket does
 *     not prevent those — the dispatcher's failover handles them. If 429s
 *     persist in production, lower this bucket; do not raise it past the
 *     docs limit.
 *
 * NOTE (deferred, decision 2026-12-09): dRPC caps a JSON-RPC batch at 3
 * items (code 31, measured). Kiseki's pool currently posts a whole attempt
 * as one batch, so a client batch of more than 3 items routed to dRPC
 * fails with code 31. Batch-size handling is intentionally not solved
 * here — it needs a design decision first, because RPC batch support
 * changes more than this package.
 */
/** Methods the free plan gates (code 35) despite the `eth_*` wildcard. */
export const DRPC_EXCLUDED_METHODS: readonly string[] = [
  "eth_newFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "txpool_*",
]

const drpcChain = (
  chain: "ethereum" | "optimism" | "bsc",
  depths: { logsDepth: number | null; stateDepth: number | null },
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "drpc",
    url_template: `https://lb.drpc.live/${chain}/{apikey}`,
    methods: ["eth_*", "trace_*", "debug_traceTransaction"],
    excludedMethods: [...DRPC_EXCLUDED_METHODS],
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    buckets: [{ capacity: 500, refill_per_second: 500 }],
  },
]

const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }

export const defaults: ProviderDefaults = {
  package: "@kiseki/drpc",
  chains: {
    ethereum: drpcChain("ethereum", FULL),
    optimism: drpcChain("optimism", FULL),
    // BSC: conservative 10,000-block depth (measured 10k–20k state).
    bsc: drpcChain("bsc", { logsDepth: 10_000, stateDepth: 10_000 }),
  },
}
