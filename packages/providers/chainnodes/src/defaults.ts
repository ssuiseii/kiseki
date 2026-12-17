import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier (Core) defaults: one instance per chain, key in the URL
 * path, one account key serving all three chains.
 *
 * Values are from live measurement (2026-12-17/18, one free-tier
 * account; Ethereum, Base, and Optimism measured end to end):
 *
 *   - Hosts: `https://mainnet.chainnodes.org/{apikey}` (Ethereum),
 *     `https://base-mainnet.chainnodes.org/{apikey}`, and
 *     `https://optimism-mainnet.chainnodes.org/{apikey}`.
 *     `web3_clientVersion` always answers `chainnodes/latest`; the
 *     node software behind the gateway differs per chain (Ethereum
 *     is served by five mixed Erigon/geth upstreams, Base and
 *     Optimism by one reth upstream each), which is why error
 *     wording varies per chain in `errors.ts` and `limits.ts`.
 *   - Methods: `eth_*`, `net_*`, `web3_*` on every chain. No
 *     `trace_*`, `debug_*`, or `txpool_*` is claimed: the gateway
 *     blocks the whole trace/debug-trace surface with
 *     `-32601 "method not supported: <method>"` (id null) even
 *     though the provider's public pricing says debug/trace are
 *     included, and the txpool/debug-raw methods answer the plain
 *     node wording `-32601 "the method ... does not exist"`. With
 *     no trace surface there is no canonical internal-transactions
 *     translation, so this package has no `translate.ts`.
 *   - Excluded despite the `eth_*` wildcard (all `-32601` unless
 *     noted): `eth_accounts`, `eth_blobBaseFee`, `eth_simulateV1`,
 *     `eth_config`, `eth_coinbase`, `eth_mining`, `eth_hashrate`,
 *     `eth_subscribe` (code 406, websocket only), and the whole
 *     filter lifecycle (`eth_newFilter` and friends — a filter can
 *     never be created, so polling one cannot serve a real request
 *     either). `eth_getProof` is additionally excluded on Base
 *     (always fails `-32602 "distance to target block exceeds
 *     maximum proof window"`, even at `latest`, 7 of 7 attempts)
 *     and on Optimism (inconsistent: 1 success against 6 identical
 *     failures). On Ethereum it works only within 128 blocks of
 *     the head; see the proof profile in `limits.ts`.
 *   - Archive: Ethereum is full archive (logs, state, and receipts
 *     reach genesis). Base is a pruned node with a sliding window
 *     of 1,296,000 blocks for logs and state (the floor moved with
 *     the head across two measurement cycles, window 1,296,029
 *     both times; receipts follow the same window). Optimism has
 *     a FIXED floor at the Bedrock genesis block 105,235,063
 *     (bisected exactly), so its effective depth grows as the head
 *     advances; the declared 55,729,185 is head-minus-floor at
 *     measurement time and therefore conservative afterwards —
 *     the archive matchers in `errors.ts` are the backstop for
 *     anything the declared depth misjudges.
 *   - Rate: no HTTP 429 was ever observed. The gateway serializes
 *     requests per key at about 2.6 HTTP requests per second
 *     aggregate (a 30-call burst finished together at about 11.8
 *     seconds; a cross-chain load test summed to the same 2.61
 *     per second, so the budget is per account, not per chain).
 *     The bucket below is declared once per chain and `index.ts`
 *     names one shared bucket group per account, so the engine
 *     meters a single budget for the whole account. Capacity 12,
 *     refill 2.5 per second, priced per HTTP request — see
 *     `costs.ts` for why the pricing is per request, not per item
 *     and why the capacity covers a cold `eth_getLogs` burst
 *     (head fetch, probe, and four concurrent chunk workers).
 *   - Batch: at most 100 items (101 answers one error object with
 *     `id: null`, code `-32606 "Batch size too big."`). A batch
 *     counts as one HTTP request against the serialization budget
 *     (100-item batches sustained 267 items per second), so
 *     `counts_batch_as_one_request` is on. Gateway quirks the
 *     engine already absorbs: a batch item with `id: null` is
 *     answered with a bare `null` entry (the engine reads the
 *     item as missing and fails over, never as an empty success);
 *     a single request with `id: null` is answered under a
 *     gateway-assigned random id (the engine matches single-item
 *     responses by position); an empty batch answers HTTP 200
 *     with an empty body (the engine never sends one — an attempt
 *     with nothing to send returns before any fetch).
 *   - Latency: simple calls answer at P50 810–990 ms, and errors
 *     are slow — the gateway retries failing calls against its
 *     upstreams, so limit and missing-data errors routinely take
 *     1–14 seconds. `index.ts` therefore defaults the attempt
 *     timeout to 20 seconds; a 10-second timeout would cut those
 *     errors off mid-flight and misread them as transport
 *     failures, which would break limit splitting.
 *   - Wrong key: HTTP 401 with a JSON-RPC body
 *     (`{"error":{"code":401,"message":"invalid api key"}}`). The
 *     engine classifies any HTTP 401 as unauthorized before
 *     reading the body, so no matcher is needed for it.
 */
/** Methods absent or blocked on every chain, despite the wildcards. */
export const CHAINNODES_EXCLUDED_METHODS: readonly string[] = [
  "eth_accounts",
  "eth_blobBaseFee",
  "eth_simulateV1",
  "eth_config",
  "eth_coinbase",
  "eth_mining",
  "eth_hashrate",
  // Websocket only (code 406 over HTTP).
  "eth_subscribe",
  // The filter lifecycle: creation is absent, so no filter can exist.
  "eth_newFilter",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_uninstallFilter",
]

/** The three chains this package serves. */
export const CHAINNODES_CHAINS = ["ethereum", "base", "optimism"] as const

export type ChainnodesChain = (typeof CHAINNODES_CHAINS)[number]

const HOSTS: Record<ChainnodesChain, string> = {
  ethereum: "https://mainnet.chainnodes.org/{apikey}",
  base: "https://base-mainnet.chainnodes.org/{apikey}",
  optimism: "https://optimism-mainnet.chainnodes.org/{apikey}",
}

const DEPTHS: Record<
  ChainnodesChain,
  { logsDepth: number; stateDepth: number }
> = {
  ethereum: {
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  // Sliding pruned window, measured at 1,296,029 blocks twice.
  base: { logsDepth: 1_296_000, stateDepth: 1_296_000 },
  // Fixed Bedrock floor at block 105,235,063; depth at measurement.
  optimism: { logsDepth: 55_729_185, stateDepth: 55_729_185 },
}

const chainnodesChain = (
  chain: ChainnodesChain,
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "chainnodes",
    url_template: HOSTS[chain],
    methods: ["eth_*", "net_*", "web3_*"],
    excludedMethods: [
      ...CHAINNODES_EXCLUDED_METHODS,
      // Proof window: Base always fails, Optimism is inconsistent.
      ...(chain === "ethereum" ? [] : ["eth_getProof"]),
    ],
    logsDepth: DEPTHS[chain].logsDepth,
    stateDepth: DEPTHS[chain].stateDepth,
    buckets: [{ capacity: 12, refill_per_second: 2.5 }],
    counts_batch_as_one_request: true,
  },
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/chainnodes",
  chains: {
    ethereum: chainnodesChain("ethereum"),
    base: chainnodesChain("base"),
    optimism: chainnodesChain("optimism"),
  },
}
