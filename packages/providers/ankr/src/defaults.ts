import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults for the simplified form: one entry expands to two
 * instances per chain, with different bucket identities because the two
 * APIs are metered in different units (credits vs RPS/RPM).
 *
 *   - Advanced API: `https://rpc.ankr.com/multichain/{apikey}`, methods
 *     `ankr_*`, bucket 1200 credits (≈1.7 AAPI calls/second sustained at
 *     700 credits per call).
 *   - Node API: `https://rpc.ankr.com/<alias>/{apikey}`, methods `eth_*`,
 *     buckets 15 RPS + 600 RPM.
 *
 * Archive depths were measured live 2026-12-10 and re-measured
 * 2026-12-12: the Node API serves full archive on ethereum, base, bsc
 * and polygon (state at block 1 answered); arbitrum serves logs back
 * to genesis (blocks 1-9, 10M, 20M, 30M answered) and state back
 * about 500M blocks (blocks at head-150k through head-500M and block
 * 30M answered; blocks 1, 10M, 20M fail with -32055 "No nodes
 * available"). The state boundary sits between absolute blocks 20M
 * (fails) and 30M (answers), so it is not yet known whether the limit
 * is a sliding ~500M-block window from head or a fixed early block
 * around 25M. Declaring 500,000,000 as a sliding window is safe under
 * either model: if sliding, the value is exact; if a fixed floor, the
 * window only excludes some old blocks that could in fact be served,
 * and never routes a request that is certain to fail. Re-measure
 * periodically as the head moves: under a fixed floor the effective
 * depth grows over time, under a sliding window it stays put.
 * Optimism is unmeasured (the tested key is not allowed for that
 * chain — every call is refused with HTTP 403, code -32052), so it
 * declares `null` depths — never route history there until measured.
 * The Advanced API instances serve indexed history for their `ankr_*`
 * methods (full depth assumed, unmeasured); the depths only gate
 * `eth_getLogs` candidates, which the Advanced API does not serve.
 * Only the ethereum node URL is measured live from this repo; the
 * other node URLs follow Ankr's documented per-chain pattern
 * (`rpc.ankr.com/<chain>`), with the alias taken from
 * `ANKR_CHAIN_ALIASES` above.
 */
const ankrChain = (
  alias: string,
  nodeDepths: { logsDepth: number | null; stateDepth: number | null },
  nodeExcludedMethods?: readonly string[],
): ProviderDefaults["chains"][string] => [
  {
    suffix: "aapi",
    provider: "ankr-aapi",
    url_template: "https://rpc.ankr.com/multichain/{apikey}",
    methods: ["ankr_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
    buckets: [{ capacity: 1200, refill_per_second: 1200 }],
  },
  {
    suffix: "node",
    provider: "ankr-node",
    url_template: `https://rpc.ankr.com/${alias}/{apikey}`,
    methods: ["eth_*"],
    ...(nodeExcludedMethods === undefined
      ? {}
      : { excludedMethods: [...nodeExcludedMethods] }),
    logsDepth: nodeDepths.logsDepth,
    stateDepth: nodeDepths.stateDepth,
    buckets: [
      { capacity: 15, refill_per_second: 15 },
      { capacity: 600, refill_per_second: 10 },
    ],
  },
]

const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }

// The filter lifecycle family is refused on the Node API with -32075
// "Method disabled", measured consistently across chains. The three
// creation methods were measured directly; the three follow-up methods
// were not measured directly (no filter id can exist while creation
// always fails), but they belong to the same family and cannot succeed
// without one, so the whole family is excluded together.
const FILTER_METHODS = [
  "eth_newFilter",
  "eth_newBlockFilter",
  "eth_newPendingTransactionFilter",
  "eth_getFilterChanges",
  "eth_getFilterLogs",
  "eth_uninstallFilter",
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/ankr",
  chains: {
    ethereum: ankrChain("eth", FULL, FILTER_METHODS),
    base: ankrChain("base", FULL, FILTER_METHODS),
    bsc: ankrChain("bsc", FULL, FILTER_METHODS),
    polygon: ankrChain("polygon", FULL, FILTER_METHODS),
    // Arbitrum: logs to genesis, state about 500M blocks back (see the
    // header comment for the sliding-window vs fixed-floor caveat).
    arbitrum: ankrChain(
      "arbitrum",
      { logsDepth: Number.POSITIVE_INFINITY, stateDepth: 500_000_000 },
      FILTER_METHODS,
    ),
    // Optimism: unmeasured — null depths, never route history here.
    optimism: ankrChain("optimism", { logsDepth: null, stateDepth: null }, FILTER_METHODS),
  },
}
