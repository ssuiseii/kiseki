import type { ProviderDefaults } from "@kiseki/engine"

/**
 * Free-tier defaults for the simplified form.
 *
 * Networks: the four the research note measured alive (`eth-mainnet`,
 * `base-mainnet`, `arb-mainnet`, `polygon-mainnet`), plus `bnb-mainnet`
 * (BSC) per Alchemy's docs. Methods: `eth_*` only —
 * `trace_*` and `debug_*` are NOT claimed, because the research note
 * measured them rejected entirely on the Free tier (`-32600` "not available
 * on the Free tier"); claiming them would burn CU on requests that can
 * never succeed. Archive is full on all five chains — measured on the
 * first four; BSC archive per Alchemy's docs, not yet verified live
 * through Kiseki. Bucket: 330 CU/s, the example value from the
 * full-form config.
 *
 * A paid plan (PAYG) that serves `trace_*`/`debug_*` is out of scope here:
 * it uses a partial override or the full form.
 */
const alchemyChain = (network: string): ProviderDefaults["chains"][string] => [
  {
    suffix: "",
    provider: "alchemy",
    url_template: `https://${network}.g.alchemy.com/v2/{apikey}`,
    methods: ["eth_*"],
    // Full archive on the four measured chains; BSC per Alchemy's docs,
    // not yet verified live through Kiseki (unmeasured assumption).
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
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
  },
}
