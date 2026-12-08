/**
 * The `eth_getLogs` planner — a pure function.
 *
 * Input: a block range, one provider's declared limit profile (limits.ts),
 * and an optional density estimate (logs per block, learned from previous
 * chunks). Output: the chunk list, or a budget error. No I/O, no clock,
 * no provider names: the planner cannot tell Alchemy from a future drpc —
 * it only reads numbers from the profile. That is the whole point of the
 * locked principle: a new provider works by declaring its profile alone.
 *
 * Chunk sizing, in order:
 *
 *  0. Fixed cap: no chunk is ever larger than `GETLOGS_CHUNK_BLOCKS`
 *     (10 blocks, locked by Veliona, 8 Dec 2026 — a 100-block item is
 *     10 chunks of 10, whichever provider serves it). This is the
 *     greatest common denominator: Alchemy's 10-block limit, and it
 *     keeps one item cheap and fast no matter the provider.
 *  1. A declared `maxBlockRange` caps the chunk directly (Alchemy: 10).
 *  2. Otherwise a declared `maxResults` caps it through the density
 *     estimate: `floor(maxResults / logsPerBlock)` (Ankr: 10,000 results).
 *  3. With no estimate at all the start is conservative: 10 blocks — the
 *     measured unfiltered Ankr start that passed twice on all chains.
 *  4. When the profile flags `unknownRangeLimit`, density-derived chunks
 *     are capped at 1,000 blocks — the research note's conservative bound
 *     (1,000 blocks passed on all chains for Ankr `-32062`), not a
 *     measured threshold, and never presented as one — before the
 *     fixed 10-block cap in step 0 is applied.
 */

import type { MethodLimitProfile } from "./limits.js"

export type LogChunk = {
  fromBlock: number
  toBlock: number
}

export type PlanGetLogsInput = {
  fromBlock: number
  toBlock: number
  /** The profile of the provider this plan is for, or `null` (unknown). */
  profile: MethodLimitProfile | null
  /**
   * Observed logs per block for this filter (e.g. the running mean of
   * finished chunks). Absent = unknown density: start conservative.
   */
  estimatedLogsPerBlock?: number
  /** Maximum upstream calls this item may spend. Default 100. */
  maxCalls?: number
}

export type PlanGetLogsResult =
  | { ok: true; chunks: LogChunk[] }
  | {
      ok: false
      reason: "invalid_range" | "call_budget_exceeded"
      /** Chunks the range would need at this profile's limits. */
      callsNeeded: number
      maxCalls: number
    }

/** Fixed `eth_getLogs` chunk size (locked by Veliona, 8 Dec 2026). */
export const GETLOGS_CHUNK_BLOCKS = 10

/** Conservative chunk when nothing is known about the range or density. */
export const DEFAULT_INITIAL_CHUNK_BLOCKS = 10

/**
 * Conservative cap for density-derived chunks when the provider's
 * block-range limit is unknown/inconsistent (Ankr `-32062`).
 */
export const UNKNOWN_RANGE_LIMIT_CHUNK_CAP = 1000

export function planGetLogs(input: PlanGetLogsInput): PlanGetLogsResult {
  const { fromBlock, toBlock, profile } = input
  const maxCalls = input.maxCalls ?? 100
  const rangeBlocks = toBlock - fromBlock + 1
  if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock) || rangeBlocks < 1) {
    return { ok: false, reason: "invalid_range", callsNeeded: 0, maxCalls }
  }

  let blockCap: number
  if (profile?.maxBlockRange !== null && profile?.maxBlockRange !== undefined) {
    blockCap = profile.maxBlockRange
  } else if (
    profile?.maxResults !== null &&
    profile?.maxResults !== undefined &&
    input.estimatedLogsPerBlock !== undefined &&
    input.estimatedLogsPerBlock > 0
  ) {
    blockCap = Math.max(1, Math.floor(profile.maxResults / input.estimatedLogsPerBlock))
    if (profile.unknownRangeLimit === true) {
      blockCap = Math.min(blockCap, UNKNOWN_RANGE_LIMIT_CHUNK_CAP)
    }
  } else {
    blockCap = DEFAULT_INITIAL_CHUNK_BLOCKS
  }
  blockCap = Math.max(1, Math.floor(blockCap))
  // Fixed 10-block chunks (locked, 8 Dec 2026): even a provider that
  // could serve a wider chunk is asked for 10 blocks at a time.
  blockCap = Math.min(blockCap, GETLOGS_CHUNK_BLOCKS)

  const chunks: LogChunk[] = []
  for (let start = fromBlock; start <= toBlock; start += blockCap) {
    chunks.push({ fromBlock: start, toBlock: Math.min(toBlock, start + blockCap - 1) })
  }
  if (chunks.length > maxCalls) {
    return { ok: false, reason: "call_budget_exceeded", callsNeeded: chunks.length, maxCalls }
  }
  return { ok: true, chunks }
}
