/**
 * Ankr's declared `eth_getLogs` limits (limits.ts).
 *
 * Measured (research notes, 24 Nov 2026): max 10,000 results (TERUKUR),
 * verbatim `-32200 "query exceeds max results 10000, retry with the
 * range 26464256-26464264"`. Its second, block-range limit is
 * INCONSISTENT (`-32062 "Block range is too large"`: 7,000 blocks
 * failed at one start, 10,000 passed at an older start), so
 * `maxBlockRange` is `null` and `unknownRangeLimit` is true — the
 * planner caps density-derived chunks at 1,000 blocks instead of
 * trusting any threshold. Archive is false for both Ankr instances in
 * the simplified form (conservative, mirroring the full-form example).
 * Unfiltered start: 10 blocks passed twice on all chains.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export const ANKR_LIMITS: readonly MethodLimitProfile[] = [
  {
    method: "eth_getLogs",
    maxBlockRange: null,
    maxResults: 10000,
    archive: false,
    unknownRangeLimit: true,
    matchLimitError: (error) => {
      if (error.code === -32200) return "result_count"
      if (error.code === -32062) return "block_range"
      return null
    },
  },
]
