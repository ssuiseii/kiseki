import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults: one instance per chain behind the key-in-path
 * URL `https://rpc.nodeflare.app/{slug}/v1/{key}` (`bnb` for BSC,
 * `eth` for Ethereum).
 *
 * Values are from live measurement (2026-12-17, one free-tier
 * account; BSC measured end to end, Ethereum spot-measured):
 *
 *   - Node software differs per chain, and the method surface follows
 *     it. BSC runs a geth fork: the full `eth_*` surface including the
 *     filter lifecycle, `debug_*`, and `txpool_*` (the local pool
 *     only — 5 pending, 448 queued, where a fuller mempool view shows
 *     thousands), but NO `trace_*` namespace at all. Ethereum runs
 *     reth: `trace_transaction`, `trace_filter` (100-block range
 *     cap), and `debug_traceTransaction` are measured; the rest of
 *     the Ethereum surface is claimed only where it was probed, which
 *     is why the Ethereum method list names its debug/trace methods
 *     explicitly instead of claiming `debug_*`/`trace_*` whole.
 *   - Rate limit: 10 requests per second per account. The docs say
 *     10/second; concurrent bursts agree (a burst of 25 answered 11
 *     and rejected 14 with HTTP 429, a burst of 50 answered 10 and
 *     rejected 40), so the bucket below is capacity 10, refill
 *     10/second, metered once per account through the shared bucket
 *     group in `index.ts`. Batches count as one HTTP request against
 *     the limit, so `counts_batch_as_one_request` is on.
 *   - Batch: up to 100 calls per request (100 answered in full);
 *     101 or more is rejected whole. The gateway's own batch cap is
 *     far below 100, so the batch limit never binds.
 *   - BSC archive is bounded and slides. Blocks exist from block
 *     67,750,624 (older `eth_getBlockByNumber` answers `null`), logs
 *     from the same floor; state and traces reach about 1.61 million
 *     blocks back (roughly nine days), and the floor moved during
 *     measurement. The declared depths keep a margin under both
 *     floors: `logsDepth: 70_000_000`, `stateDepth: 1_500_000`.
 *     Ethereum is full archive (logs and state reach genesis).
 *   - Receipts are pruned on their own schedule, far inside the
 *     state window: BSC receipts exist only from block 137,469,485,
 *     Ethereum only from block 26,600,000 (about 48 thousand blocks
 *     behind the head). Below the floor `eth_getTransactionReceipt`
 *     answers `null` — indistinguishable from a transaction that
 *     does not exist — and `eth_getBlockReceipts` answers `null`
 *     where archive providers answer the block's receipts. Archive
 *     eligibility cannot guard hash-parameter methods, so both
 *     receipt methods are excluded on both chains: this provider
 *     serves them only near the head, and "only near the head" is
 *     not a claim a method list can make.
 *   - BSC exclusions: `eth_hashrate` is absent (code -32601);
 *     `eth_coinbase` exists but always answers -32000 `"etherbase
 *     must be explicitly specified"`; `eth_subscribe` answers -32601
 *     `"notifications not supported"`. `eth_mining` answers `false`
 *     and stays claimed. Ethereum exclusions repeat the same three
 *     plus the filter lifecycle, unmeasured there and excluded
 *     conservatively.
 *   - Wrong key: HTTP 401 with an `{"error":"invalid_api_key"}`
 *     body; the engine classifies any HTTP 401 as unauthorized
 *     before reading the body.
 *
 * `kiseki_getInternalTransactionsByTransaction` is served from
 * `trace_transaction` on Ethereum and from a three-step
 * `debug_traceTransaction` plan on BSC (see `translate.ts`). BSC has
 * no `trace_filter`, so internal transactions by address cannot be
 * served there; Ethereum `trace_filter` could serve it by scanning,
 * but the method is already covered by the explorer provider, so
 * this package does not claim the by-address translation.
 */
export const NODEFLARE_BSC_EXCLUDED_METHODS: readonly string[] = [
  "eth_hashrate",
  "eth_coinbase",
  "eth_subscribe",
  // Receipts are pruned far inside the state window (see above).
  "eth_getTransactionReceipt",
  "eth_getBlockReceipts",
]

export const NODEFLARE_ETHEREUM_EXCLUDED_METHODS: readonly string[] = [
  // Unmeasured on Ethereum; excluded conservatively.
  "eth_coinbase",
  "eth_mining",
  "eth_hashrate",
  "eth_subscribe",
  "eth_newFilter",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_uninstallFilter",
  // Receipts are pruned far inside the archive window (see above).
  "eth_getTransactionReceipt",
  "eth_getBlockReceipts",
]

/** The two chains this package serves. */
export const NODEFLARE_CHAINS = ["ethereum", "bsc"] as const

export type NodeflareChain = (typeof NODEFLARE_CHAINS)[number]

export const defaults: ProviderDefaults = {
  package: "@kiseki/nodeflare",
  chains: {
    ethereum: [
      {
        suffix: "",
        provider: "nodeflare",
        url_template: "https://rpc.nodeflare.app/eth/v1/{apikey}",
        methods: [
          "eth_*",
          "net_*",
          "web3_*",
          "debug_traceTransaction",
          "trace_transaction",
          "trace_filter",
        ],
        excludedMethods: [...NODEFLARE_ETHEREUM_EXCLUDED_METHODS],
        logsDepth: Number.POSITIVE_INFINITY,
        stateDepth: Number.POSITIVE_INFINITY,
        buckets: [{ capacity: 10, refill_per_second: 10 }],
        counts_batch_as_one_request: true,
      },
    ],
    bsc: [
      {
        suffix: "",
        provider: "nodeflare",
        url_template: "https://rpc.nodeflare.app/bnb/v1/{apikey}",
        methods: ["eth_*", "net_*", "web3_*", "debug_*", "txpool_*"],
        excludedMethods: [...NODEFLARE_BSC_EXCLUDED_METHODS],
        logsDepth: 70_000_000,
        stateDepth: 1_500_000,
        buckets: [{ capacity: 10, refill_per_second: 10 }],
        counts_batch_as_one_request: true,
      },
    ],
  },
}
