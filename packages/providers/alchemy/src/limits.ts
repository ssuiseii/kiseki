/**
 * Alchemy's declared `eth_getLogs` limits (limits.ts).
 *
 * Measured live 24 Nov 2026, re-measured 12 Dec 2026:
 * max 10 blocks inclusive, no observed result cap (9,638 logs seen in
 * one call; later 20,247 in one call — the 10-block range cap binds
 * long before any result cap could). The limit error, verbatim:
 * `-32600 "Under the Free tier plan, you can make eth_getLogs requests
 * with up to a 10 block range. ... Upgrade to PAYG for expanded block
 * range."` — note the code is `-32600`, shared with method refusals, so
 * the matcher reads the message, never the code alone. Archive is full
 * on five chains, measured live through block 1 (BSC archive, once
 * only per docs, is now measured live too); Optimism declares unknown
 * depths instead — so this is a factory, and `index.ts` passes each
 * instance's own depths (Ankr/dRPC precedent). `ALCHEMY_LIMITS` keeps
 * the full-archive profile for the five full chains and for existing
 * consumers.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export type AlchemyArchiveDepths = {
  logsDepth: number | null
  stateDepth: number | null
}

export const alchemyLimits = (depths: AlchemyArchiveDepths): readonly MethodLimitProfile[] => [
  {
    method: "eth_getLogs",
    maxBlockRange: 10,
    maxResults: null,
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    matchLimitError: (error) =>
      error.code === -32600 && /up to a 10 block range/i.test(error.message)
        ? "block_range"
        : null,
  },
]

export const ALCHEMY_LIMITS: readonly MethodLimitProfile[] = alchemyLimits({
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
})
