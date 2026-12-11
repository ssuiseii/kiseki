/**
 * Alchemy conformance: defaults and the per-chain limit profile.
 * Values are the live measurement of 2026-12-12 (six chains, ~322
 * probes, one Free-tier key): full archive on five chains, Optimism
 * depths unknown, edge methods refused verbatim on all six chains.
 */

import { describe, expect, test } from "vitest"
import { defaults } from "../src/defaults.js"
import { alchemyLimits, ALCHEMY_LIMITS } from "../src/limits.js"

describe("Alchemy defaults", () => {
  test("serves six chains on their per-network hosts", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual([
      "arbitrum",
      "base",
      "bsc",
      "ethereum",
      "optimism",
      "polygon",
    ])
    expect(defaults.chains["ethereum"]![0]!.url_template).toBe(
      "https://eth-mainnet.g.alchemy.com/v2/{apikey}",
    )
    expect(defaults.chains["optimism"]![0]!.url_template).toBe(
      "https://opt-mainnet.g.alchemy.com/v2/{apikey}",
    )
    expect(defaults.chains["bsc"]![0]!.url_template).toBe(
      "https://bnb-mainnet.g.alchemy.com/v2/{apikey}",
    )
    for (const chain of ["ethereum", "base", "arbitrum", "polygon", "bsc", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.methods).toEqual(["eth_*"])
    }
  })

  test("archive depths: full on five chains, unknown for optimism", () => {
    for (const chain of ["ethereum", "base", "arbitrum", "polygon", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    }
    // Optimism: logs fail hard before the Bedrock era (fixed floor,
    // not a sliding window) and the block-1 state values are doubtful,
    // so neither depth is claimed.
    expect(defaults.chains["optimism"]![0]!.logsDepth).toBeNull()
    expect(defaults.chains["optimism"]![0]!.stateDepth).toBeNull()
  })

  test("refused edge methods are excluded on every chain, filter methods are not", () => {
    for (const chain of ["ethereum", "base", "arbitrum", "polygon", "bsc", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.excludedMethods).toEqual([
        "eth_coinbase",
        "eth_mining",
        "eth_getUncleCountByNumber",
      ])
    }
  })
})

describe("Alchemy limits", () => {
  test("declares 10 blocks, no result cap, and follows each instance's own depths", () => {
    const full = alchemyLimits({
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })[0]!
    expect(full.maxBlockRange).toBe(10)
    expect(full.maxResults).toBeNull()
    expect(full.logsDepth).toBe(Number.POSITIVE_INFINITY)
    const optimism = alchemyLimits({ logsDepth: null, stateDepth: null })[0]!
    expect(optimism.maxBlockRange).toBe(10)
    expect(optimism.logsDepth).toBeNull()
    expect(optimism.stateDepth).toBeNull()
    // The shared constant keeps the full-archive profile.
    expect(ALCHEMY_LIMITS[0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(ALCHEMY_LIMITS[0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
  })
})
