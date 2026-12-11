import type { ProviderDefaults, ProviderInstanceDefaults } from "@kiseki/engine"

/**
 * kiseki chain name → Blockscout numeric chain id (the `{chainId}` in the
 * universal host path). A chain with no entry makes `buildHttpRequest` return
 * `undefined` — invalid params, never a guess.
 */
export const BLOCKSCOUT_CHAIN_IDS: Readonly<Record<string, number>> = {
  // Mainnets
  ethereum: 1,
  optimism: 10,
  arbitrum: 42161,
  "arbitrum-one": 42161,
  base: 8453,
  polygon: 137,
  zksync: 324,
  avalanche: 43114,
  gnosis: 100,
  linea: 59144,
  scroll: 534352,
  mantle: 5000,
  blast: 81457,
  mode: 34443,
  zora: 7777777,
  // Testnets
  sepolia: 11155111,
  "base-sepolia": 84532,
  "optimism-sepolia": 11155420,
  "arbitrum-sepolia": 421614,
  "polygon-amoy": 80002,
}

/** Resolve the Blockscout chain id for a kiseki chain, or `undefined`. */

/**
 * Free-tier defaults for the simplified form.
 *
 * Every chain in `BLOCKSCOUT_CHAIN_IDS` gets a universal-host instance
 * (bucket 100.000 credits, refill 100). A public per-instance host is
 * added only where one is measured: `eth.blockscout.com` and
 * `base.blockscout.com` (full browser header set, measured 2026-12-05).
 * Public hosts for other featured chains (Polygon, zkSync) are unmeasured,
 * so those chains get the universal instance only until measured — the
 * 402 regroup then has no public candidate there, exactly as in the
 * full-form example.
 *
 * Base is public-only: it is a verified featured chain, so the universal
 * host deterministically answers 402 there and is not a useful candidate.
 * The public instance uses the synthetic public key, costs 0, and its
 * bucket (180, refill 3) is only a safety valve.
 */
// Blockscout serves indexed history for its canonical methods, so its
// depths are full (it does not serve raw eth_getLogs at all).
const universalInstance = (chainId: number): ProviderInstanceDefaults => ({
  suffix: "",
  provider: "blockscout",
  url_template: `https://api.blockscout.com/${chainId}/api/v2`,
  methods: ["blockscout_*"],
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
  buckets: [{ capacity: 100000, refill_per_second: 100 }],
})

const publicInstance = (host: string): ProviderInstanceDefaults => ({
  suffix: "public",
  provider: "blockscout",
  url_template: `https://${host}/api/v2`,
  methods: ["blockscout_*"],
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
  buckets: [{ capacity: 180, refill_per_second: 3 }],
  costs: { "blockscout_*": 0 },
  publicKey: true,
})

/** Public per-instance hosts measured from this repo (chain → host). */

/** Public per-instance hosts measured from this repo (chain → host). */
const PUBLIC_HOSTS: Readonly<Record<string, string>> = {
  ethereum: "eth.blockscout.com",
  base: "base.blockscout.com",
}

const blockscoutChains = (): ProviderDefaults["chains"] => {
  const chains: Record<string, ProviderInstanceDefaults[]> = {}
  for (const [chain, chainId] of Object.entries(BLOCKSCOUT_CHAIN_IDS)) {
    const host = PUBLIC_HOSTS[chain]
    if (chain === "base" && host !== undefined) {
      chains[chain] = [publicInstance(host)]
    } else if (host !== undefined) {
      chains[chain] = [universalInstance(chainId), publicInstance(host)]
    } else {
      chains[chain] = [universalInstance(chainId)]
    }
  }
  return chains
}

export const defaults: ProviderDefaults = {
  package: "@kiseki/blockscout",
  chains: blockscoutChains(),
}
