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
 * trusting any threshold. Archive is per-chain, not per-provider —
 * measured live 2026-12-10 (notes/research-notes/ankr-archive.md):
 * full archive on ethereum, base, bsc, polygon; arbitrum bounded to
 * head-100k; optimism unmeasured — so this is a factory, and
 * `index.ts` passes each instance's own archive depths (dRPC precedent).
 * Unfiltered start: 10 blocks passed twice on all chains.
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
      if (error.code === -32062) return "block_range"
      return null
    },
  },
]
