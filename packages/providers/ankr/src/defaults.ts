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
 * Archive depths were measured live 2026-12-10
 * (notes/research-notes/ankr-archive.md): the Node API serves full
 * archive on ethereum, base, bsc and polygon (state at block 1
 * answered); arbitrum serves archive back to head-100k but not
 * genesis (blocks 1/1000 answer -32055 "No nodes available");
 * optimism is unmeasured (the tested key is not allowed for that
 * chain), so it declares `null` depths — never route history there
 * until measured. Arbitrum logs depth is assumed 100k, same as its
 * measured state depth, until logs are measured separately. The
 * Advanced API instances serve indexed history for their `ankr_*`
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
    logsDepth: nodeDepths.logsDepth,
    stateDepth: nodeDepths.stateDepth,
    buckets: [
      { capacity: 15, refill_per_second: 15 },
      { capacity: 600, refill_per_second: 10 },
    ],
  },
]

const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }

export const defaults: ProviderDefaults = {
  package: "@kiseki/ankr",
  chains: {
    ethereum: ankrChain("eth", FULL),
    base: ankrChain("base", FULL),
    bsc: ankrChain("bsc", FULL),
    polygon: ankrChain("polygon", FULL),
    // Arbitrum: state measured to head-100k; logs assumed the same
    // until measured separately (unmeasured assumption).
    arbitrum: ankrChain("arbitrum", { logsDepth: 100_000, stateDepth: 100_000 }),
    // Optimism: unmeasured — null depths, never route history here.
    optimism: ankrChain("optimism", { logsDepth: null, stateDepth: null }),
  },
}
