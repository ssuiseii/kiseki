/**
 * Alchemy's declared `eth_getLogs` limits (limits.ts).
 *
 * Measured (research notes, 24 Nov 2026): max 10 blocks inclusive
 * (TERUKUR), no observed result cap (9,638 logs seen in one call).
 * The limit error, verbatim:
 * `-32600 "Under the Free tier plan, you can make eth_getLogs requests
 * with up to a 10 block range. ... Upgrade to PAYG for expanded block
 * range."` — note the code is `-32600`, shared with method refusals, so
 * the matcher reads the message, never the code alone. Archive is full
 * on all four measured chains.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export const ALCHEMY_LIMITS: readonly MethodLimitProfile[] = [
  {
    method: "eth_getLogs",
    maxBlockRange: 10,
    maxResults: null,
    // Full archive on all measured chains (BSC: docs only, unmeasured).
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
    matchLimitError: (error) =>
      error.code === -32600 && /up to a 10 block range/i.test(error.message)
        ? "block_range"
        : null,
  },
]
