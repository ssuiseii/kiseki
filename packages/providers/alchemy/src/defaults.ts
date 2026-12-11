import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults for the simplified form.
 *
 * Networks: the six measured alive (`eth-mainnet`, `base-mainnet`,
 * `arb-mainnet`, `polygon-mainnet`, `opt-mainnet`, `bnb-mainnet`).
 * Methods: `eth_*` only — `trace_*` and `debug_*` are NOT claimed,
 * because they were measured rejected entirely on the Free tier
 * (`-32600` "not available on the Free tier"); claiming them would burn CU on requests that can never succeed. Archive is full
 * on five chains, measured live through block 1 (BSC archive, once
 * only per docs, is now measured live too: state and logs answer at
 * genesis). Bucket: 330 CU/s, the example value from the full-form
 * config.
 *
 * A paid plan (PAYG) that serves `trace_*`/`debug_*` is out of scope here:
 * it uses a partial override or the full form.
 */

type ArchiveDepths = { logsDepth: number | null; stateDepth: number | null }

const FULL: ArchiveDepths = {
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
}

// Edge methods inside `eth_*` that the Free tier refuses on every chain
// with -32600 "Unsupported method: <method> on <NETWORK>_MAINNET",
// measured verbatim on all six chains. Excluding them up front saves
// calls that can never succeed; the capability matcher already
// recognises the same refusal shape reactively.
const REFUSED_EDGE_METHODS = ["eth_coinbase", "eth_mining", "eth_getUncleCountByNumber"]

const alchemyChain = (
  network: string,
  depths: ArchiveDepths = FULL,
): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "alchemy",
    url_template: `https://${network}.g.alchemy.com/v2/{apikey}`,
    // The filter lifecycle methods (`eth_newFilter`,
    // `eth_getFilterChanges`, `eth_getFilterLogs`, `eth_newBlockFilter`,
    // `eth_newPendingTransactionFilter`, `eth_uninstallFilter`) are NOT
    // excluded: they were measured working end to end on all six
    // chains, so excluding them would refuse calls the tier serves.
    methods: ["eth_*"],
    excludedMethods: [...REFUSED_EDGE_METHODS],
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    buckets: [{ capacity: 330, refill_per_second: 330 }],
  },
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/alchemy",
  chains: {
    ethereum: alchemyChain("eth-mainnet"),
    base: alchemyChain("base-mainnet"),
    arbitrum: alchemyChain("arb-mainnet"),
    polygon: alchemyChain("polygon-mainnet"),
    bsc: alchemyChain("bnb-mainnet"),
    // Optimism: depths unknown, not full archive. Logs before the
    // Bedrock era fail hard with -32001, and the failure boundary sits
    // between blocks 105,200,000 and 105,500,000 — a fixed early-block
    // floor, not a sliding window from the head, so no sliding depth
    // can state it exactly. State answers at every depth, but the
    // block-1 values are doubtful (a bridged token's code at block 1
    // is byte-identical to latest, and its supply there is already
    // non-zero), so the state depth is not verified either. Both
    // depths are therefore unknown: recent ranges (within 128 blocks
    // of the head) and latest-state reads still route here, deeper
    // history does not. Follow-up: a fixed earliest-block floor, once
    // the depth model can express one.
    optimism: alchemyChain("opt-mainnet", { logsDepth: null, stateDepth: null }),
  },
}
