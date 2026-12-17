import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults: one instance per chain, each on its own
 * network host with the key in the URL path.
 *
 * Values are from live measurement (2026-12-17, one free-tier
 * account, five chains measured end to end):
 *
 *   - Hosts: `https://<network>.infura.io/v3/{apikey}` with network
 *     `mainnet` (ethereum), `bsc-mainnet`, `arbitrum-mainnet`,
 *     `optimism-mainnet`, `polygon-mainnet`. One account key serves
 *     every chain.
 *   - Metering is per (key, network), not per account: draining the
 *     ethereum credit bucket left bsc, arbitrum, and polygon
 *     answering 200 in the same second, twice in a row. Bucket state
 *     is keyed by provider identity and token, so each chain
 *     instance declares its own provider identity
 *     (`infura-<chain>`): five identities, five credit budgets, one
 *     token. A single shared identity would meter all five networks
 *     against one bucket the upstream does not have.
 *   - Bucket: 500 credits per second per network, capacity 2,000
 *     credits. The capacity is conservative, not exact: admission
 *     probes accepted 2,500 credits of cheap calls in one batch and
 *     cut standard calls after roughly 1,440–1,760 credits from a
 *     partly drained bucket, which fits a capacity around
 *     2,200–2,500 plus refill during processing; one refill anomaly
 *     did not fit a pure token bucket, so the exact limiter model is
 *     unresolved and the reactive parking absorbs the difference.
 *     Costs are credit-priced per method (see `costs.ts`): a bucket
 *     priced in requests cannot model a credit rate, because one
 *     `eth_getBlockReceipts` spends half the capacity while a
 *     500-item batch of `eth_chainId` fits inside it.
 *   - Quota: the free tier allows 3,000,000 credits per account per
 *     day (documented; the exhaustion error was not observed). The
 *     bucket meters the per-network rate only and does not model
 *     the daily quota. See `costs.ts` for the accounting.
 *   - Methods: `eth_*`, `net_*`, `web3_*` on every chain, including
 *     the full filter lifecycle. The whole `trace_*`, `debug_*`,
 *     and `txpool_*` surface answers -32601 on the free plan (the
 *     debug/trace APIs start at a paid plan; the refusal wears the
 *     same -32601 shape as a method that does not exist), so no
 *     canonical internal-transactions method can be served here.
 *     `debug_storageRangeAt` answers on bsc but returns null for
 *     valid parameters — degenerate, and not claimed either.
 *   - Archive: full on all five chains for logs, state, and
 *     receipts (genesis answers on every chain, including bsc).
 *     The one shallow surface is `eth_getProof`, whose trie window
 *     is far shorter than the state depth on four chains; that is
 *     declared per method in `limits.ts`, and optimism excludes the
 *     method outright because its `latest` and `pending` tags
 *     always fail there.
 *   - Batch: a hard cap of 500 items per batch, total across
 *     methods. Above it every item answers -32005 "batch size
 *     exceeds the per method rate limit" with a placeholder `id: 0`;
 *     the capability matcher claims that shape as a params
 *     regroup. Below the cap, a batch of expensive methods is cut
 *     mid-batch by the credit bucket: accepted items keep their
 *     results and limited items regroup, never a whole-batch
 *     failure. The pool posts a whole attempt as one batch, so a
 *     client batch above 500 items routed here regroups through
 *     the matcher instead of being split proactively.
 *   - A `toBlock` past the head is clamped by the provider, not
 *     rejected, so no pre-clamp is required before sending.
 *   - Wrong key: HTTP 401 with a plain-text body. The engine
 *     classifies any HTTP 401 as unauthorized before reading the
 *     body, so no matcher is needed for it here.
 */
/** Methods absent on every chain, despite the `eth_*` wildcard. */
export const INFURA_EXCLUDED_METHODS: readonly string[] = [
  "eth_coinbase",
  "eth_simulateV1",
  "eth_config",
  "eth_subscribe",
  "eth_unsubscribe",
  "eth_newPendingTransactionFilter",
]

/** The five chains this package serves. */
export const INFURA_CHAINS = [
  "ethereum",
  "bsc",
  "arbitrum",
  "optimism",
  "polygon",
] as const

export type InfuraChain = (typeof INFURA_CHAINS)[number]

const HOSTS: Record<InfuraChain, string> = {
  ethereum: "https://mainnet.infura.io/v3/{apikey}",
  bsc: "https://bsc-mainnet.infura.io/v3/{apikey}",
  arbitrum: "https://arbitrum-mainnet.infura.io/v3/{apikey}",
  optimism: "https://optimism-mainnet.infura.io/v3/{apikey}",
  polygon: "https://polygon-mainnet.infura.io/v3/{apikey}",
}

/**
 * Per-chain additions to the shared deny list, from the measured
 * method matrix. A method measured absent (-32601) on a chain is
 * excluded there even when another chain serves it: claiming it
 * would route requests to an upstream that can only refuse them,
 * while excluding a method that works costs one regroup.
 */
const CHAIN_EXCLUDED_METHODS: Record<InfuraChain, readonly string[]> = {
  // eth_blobBaseFee and eth_protocolVersion answer here; mining,
  // hashrate, and raw-transaction reads do not.
  ethereum: ["eth_mining", "eth_hashrate", "eth_getRawTransactionByHash"],
  // Mining and raw-transaction reads answer here; blob base fee,
  // protocol version, and hashrate do not.
  bsc: ["eth_blobBaseFee", "eth_protocolVersion", "eth_hashrate"],
  arbitrum: [
    "eth_blobBaseFee",
    "eth_protocolVersion",
    "eth_mining",
    "eth_hashrate",
    "eth_getRawTransactionByHash",
  ],
  // Mining answers -32603 "unimplemented" here; hashrate and
  // protocol version answer. eth_getProof is excluded because the
  // latest and pending tags always fail on this chain while
  // explicit blocks behind the head succeed: a proof request
  // naming latest can never be served here, and the state depth
  // declared for every other method must not claim it can.
  optimism: [
    "eth_blobBaseFee",
    "eth_mining",
    "eth_getRawTransactionByHash",
    "eth_getProof",
  ],
  // Mining, hashrate, and protocol version answer here. The bor_*
  // namespace is not claimed: only one bor method was measured.
  polygon: ["eth_blobBaseFee", "eth_getRawTransactionByHash"],
}

const infuraChain = (
  chain: InfuraChain,
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    // One provider identity per network: the upstream meters each
    // network's credit bucket separately, and bucket state is
    // keyed by provider identity and token.
    provider: `infura-${chain}`,
    url_template: HOSTS[chain],
    methods: ["eth_*", "net_*", "web3_*"],
    excludedMethods: [
      ...INFURA_EXCLUDED_METHODS,
      ...CHAIN_EXCLUDED_METHODS[chain],
    ],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
    buckets: [{ capacity: 2000, refill_per_second: 500 }],
  },
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/infura",
  chains: {
    ethereum: infuraChain("ethereum"),
    bsc: infuraChain("bsc"),
    arbitrum: infuraChain("arbitrum"),
    optimism: infuraChain("optimism"),
    polygon: infuraChain("polygon"),
  },
}
