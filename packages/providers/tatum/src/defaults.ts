import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults: one instance per chain, each on its own host. The
 * key travels in the `x-api-key` header (see `index.ts`), never in the
 * URL, so the templates below carry no `{apikey}` placeholder.
 *
 * Values are from live measurement (2026-12-17, one free-tier account;
 * BSC measured end to end, Ethereum spot-measured):
 *
 *   - Hosts: `https://bsc-mainnet.gateway.tatum.io` (a reth-based BSC
 *     node) and `https://ethereum-mainnet.gateway.tatum.io` (an Erigon
 *     node). One account key serves both chains.
 *   - Rate limit: 3 requests per second per ACCOUNT, shared across the
 *     account's keys (the response header `x-ttm-plan` reads
 *     `free;ratelimit=3;strategy=shared`). The bucket below (capacity 3,
 *     refill 3/second) is declared once per chain and the package names
 *     one shared bucket group per account, so the engine meters a
 *     single 3-credit budget for the whole account. Sequential pacing
 *     just under 3/second still drew an occasional HTTP 429 during
 *     measurement; the bucket sits exactly at the measured limit and
 *     the engine's reactive parking absorbs those. Concurrent bursts
 *     are queued server-side instead of rejected (a burst of 50
 *     answered with a median latency of 14.6 seconds).
 *   - Quota: the free tier is 100,000 credits per account LIFETIME
 *     (operator confirmed), priced by the documented credit table
 *     (standard calls 2, `trace_*`/`debug_*` 50 — about 2,000 trace
 *     calls or about 50,000 standard calls per account, ever). The
 *     bucket meters the rate only and does not model the lifetime
 *     quota; what the upstream answers once the credits are spent
 *     is unmeasured. See `costs.ts` for the full accounting before
 *     treating a free account as standing capacity.
 *   - Paid gates on the free plan (error code -16401, both chains):
 *     `eth_call`, `eth_createAccessList`, `eth_simulateV1`,
 *     `trace_call`, `trace_callMany`, `debug_traceCall`. They are in
 *     the deny list below — claiming `eth_*` without excluding
 *     `eth_call` would route the most common read in the namespace to
 *     an upstream that can only refuse it.
 *   - Batch: any JSON-RPC array batch is rejected whole (code -16402,
 *     one error object with `id: null`). Single-object bodies work, so
 *     one-item requests are unaffected; a multi-item client batch
 *     routed here fails over through the capability matcher.
 *   - Absent on BSC (code -32601, `Method not found: <method>`):
 *     `eth_coinbase`, `eth_mining`, `eth_hashrate`, `eth_subscribe`,
 *     the whole filter lifecycle (`eth_newFilter` and friends — a
 *     filter can never be created, so polling one cannot serve a real
 *     request either), and `trace_filter`. Everything else measured
 *     works, including `trace_*` replay variants, `debug_*` raw
 *     getters, `eth_getProof`, and `txpool_*` (`txpool_content`
 *     returns the full mempool — 6 MB and about 9,700 pending
 *     transactions on BSC — so it is claimed but expensive).
 *   - Ethereum is spot-measured, not matrix-measured: `trace_*` and
 *     `debug_traceTransaction` work, `trace_filter` is absent, and the
 *     same paid gates apply. The Ethereum deny list therefore repeats
 *     the BSC one conservatively, and `txpool_*` is not claimed there
 *     at all. An excluded method that turns out to work costs one
 *     regroup; a claimed method that does not work costs a runtime
 *     note and a wasted attempt on every request until then.
 *   - Archive: full on both chains (logs and state reach genesis;
 *     `trace_transaction` answers at block 1). The `eth_call` archive
 *     path could not be probed — the method is paid-gated — so the
 *     Infinity state depth rests on balance, code, and trace reads at
 *     block 1.
 *   - Wrong key: HTTP 401 with a `{"statusCode":401,...}` body. The
 *     engine classifies any HTTP 401 as unauthorized before reading
 *     the body, so no matcher is needed for it here.
 *
 * `kiseki_getInternalTransactionsByTransaction` is served from
 * `trace_transaction` (see `translate.ts`). There is no free
 * `trace_filter` on either chain, so internal transactions by address
 * cannot be served here.
 */
/** Methods the free plan rejects on both chains, despite the wildcards. */
export const TATUM_EXCLUDED_METHODS: readonly string[] = [
  // Paid gates (code -16401).
  "eth_call",
  "eth_createAccessList",
  "eth_simulateV1",
  "trace_call",
  "trace_callMany",
  "debug_traceCall",
  // Absent methods (code -32601).
  "eth_coinbase",
  "eth_mining",
  "eth_hashrate",
  "eth_subscribe",
  "trace_filter",
  // The filter lifecycle: creation is absent, so no filter can exist.
  "eth_newFilter",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_uninstallFilter",
]

/** The two chains this package serves. */
export const TATUM_CHAINS = ["ethereum", "bsc"] as const

export type TatumChain = (typeof TATUM_CHAINS)[number]

const HOSTS: Record<TatumChain, string> = {
  ethereum: "https://ethereum-mainnet.gateway.tatum.io",
  bsc: "https://bsc-mainnet.gateway.tatum.io",
}

const tatumChain = (
  chain: TatumChain,
  methods: string[],
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "tatum",
    url_template: HOSTS[chain],
    methods,
    excludedMethods: [...TATUM_EXCLUDED_METHODS],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
    buckets: [{ capacity: 3, refill_per_second: 3 }],
  },
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/tatum",
  chains: {
    // Spot-measured: trace and debug work, txpool unmeasured.
    ethereum: tatumChain("ethereum", ["eth_*", "net_*", "web3_*", "trace_*", "debug_*"]),
    // Matrix-measured: the full node surface minus the deny list.
    bsc: tatumChain("bsc", ["eth_*", "net_*", "web3_*", "trace_*", "debug_*", "txpool_*"]),
  },
}
