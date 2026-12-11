/**
 * Ankr's declared `eth_getLogs` limits (limits.ts).
 *
 * Measured live 24 Nov 2026, re-measured 12 Dec 2026:
 * max 10,000 results, verbatim `-32200 "query exceeds max results
 * 10000, retry with the range 26464256-26464264"`. No block-range limit
 * was found below the head up to 100,000 blocks (a zero-log filter over
 * ranges of 1,000 to 100,000 blocks always passed), so `maxBlockRange`
 * is `null` and `unknownRangeLimit` is true — the planner caps
 * density-derived chunks at 1,000 blocks instead of trusting any
 * threshold. Archive is per-chain, not per-provider — measured live
 * 2026-12-10 and re-measured 2026-12-12: full archive on ethereum,
 * base, bsc, polygon; arbitrum logs to genesis and state about 500M
 * blocks back; optimism unmeasured — so this is a factory, and
 * `index.ts` passes each instance's own archive depths (dRPC
 * precedent). Unfiltered start: 10 blocks passed twice on all chains.
 *
 * The overshoot errors are deliberately NOT limit errors: `-32062
 * "Block range is too large"` and `-32602 "block range extends beyond
 * current head block"` both mean `toBlock` is past the head (small
 * overshoot answers -32602, large overshoot -32062, and the switch
 * point differs per chain). Splitting cannot fix them — the same
 * `toBlock` still overshoots — so they return `null` here and the
 * dispatcher fails the item fast with the upstream error. The engine
 * already clamps `toBlock` to the head before sending, so reaching
 * this matcher means the clamp was bypassed or the head moved. The
 * same applies to Polygon's `-32000 "invalid block range params"`:
 * the code alone is too generic to claim, so only that exact message
 * is recognised as an overshoot signal, and it too returns `null`.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export type AnkrArchiveDepths = {
  logsDepth: number | null
  stateDepth: number | null
}

export const ankrLimits = (depths: AnkrArchiveDepths): readonly MethodLimitProfile[] => [
  {
    method: "eth_getLogs",
    maxBlockRange: null,
    maxResults: 10000,
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    unknownRangeLimit: true,
    matchLimitError: (error) => {
      if (error.code === -32200) return "result_count"
      // Overshoot, not a limit: fail fast, never split. -32062 (large
      // overshoot) and -32602 (small overshoot) both mean toBlock is
      // past the head; -32000 only counts with the exact Polygon
      // message, since the bare code is used for unrelated errors.
      if (error.code === -32062) return null
      if (error.code === -32602) return null
      if (error.code === -32000 && error.message === "invalid block range params") return null
      return null
    },
  },
]
