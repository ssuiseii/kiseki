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
 * Archive is false for both, mirroring the full-form example (conservative:
 * archive capability is not claimed for Ankr here). Only the ethereum node
 * URL is measured live from this repo; the other node URLs follow Ankr's
 * documented per-chain pattern (`rpc.ankr.com/<chain>`), with the alias
 * taken from `ANKR_CHAIN_ALIASES` above.
 */
const ankrChain = (alias: string): ProviderDefaults["chains"][string] => [
  {
    suffix: "aapi",
    provider: "ankr-aapi",
    url_template: "https://rpc.ankr.com/multichain/{apikey}",
    methods: ["ankr_*"],
    archive: false,
    buckets: [{ capacity: 1200, refill_per_second: 1200 }],
  },
  {
    suffix: "node",
    provider: "ankr-node",
    url_template: `https://rpc.ankr.com/${alias}/{apikey}`,
    methods: ["eth_*"],
    archive: false,
    buckets: [
      { capacity: 15, refill_per_second: 15 },
      { capacity: 600, refill_per_second: 10 },
    ],
  },
]

export const defaults: ProviderDefaults = {
  package: "@kiseki/ankr",
  chains: {
    ethereum: ankrChain("eth"),
    base: ankrChain("base"),
    bsc: ankrChain("bsc"),
    polygon: ankrChain("polygon"),
    arbitrum: ankrChain("arbitrum"),
    optimism: ankrChain("optimism"),
  },
}
