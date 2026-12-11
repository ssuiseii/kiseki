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
 * Chunk sizing, in order (Topic 1, Fase A — supersedes the 8 Dec 2026
 * fixed 10-block cap, which made the adaptive formula below dead code):
 *
 *  1. A declared `maxBlockRange` caps the chunk directly (Alchemy: 10).
 *  2. Otherwise a declared `maxResults` caps it through the density
 *     estimate: `floor(maxResults * 0.7 / logsPerBlock)` (Ankr: 10,000
 *     results). The 0.7 safety factor is an interim guess with no
 *     statistical foundation yet (plan §4.5): it targets 70% of the
 *     provider result cap per chunk. Once P90 density per chunk window
 *     is measured, it is replaced by `floor(maxResults / P90_density)`.
 *  3. With no estimate at all the start is conservative: 10 blocks — the
 *     measured unfiltered Ankr start that passed twice on all chains.
 *  4. No chunk is ever larger than `MAX_CHUNK_BLOCKS` (1,000 blocks,
 *     global hard cap — in particular for providers with no measured
 *     range/result cap at all, e.g. Validation Cloud Polygon).
 *  5. When the profile flags `unknownRangeLimit`, density-derived chunks
 *     are additionally capped at 1,000 blocks — the research note's
 *     conservative bound (1,000 blocks passed on all chains for Ankr
 *     `-32062`), not a measured threshold, and never presented as one.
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
   * finished chunks, or the sizing density from `DensityHistory`).
   * Absent = unknown density: start conservative.
   */
  estimatedLogsPerBlock?: number
  /** Maximum upstream calls this item may spend. Default 100. */
  maxCalls?: number
  /**
   * Additional cap on one chunk (e.g. a latency-recovery probe chunk
   * is capped small). Applied on top of the profile/density cap.
   */
  maxChunkBlocks?: number
}

/** Safety factor on the provider result cap (interim guess, plan §4.5). */
export const DENSITY_SAFETY_FACTOR = 0.7

/** Global hard cap on one chunk, whatever the provider declares. */
export const MAX_CHUNK_BLOCKS = 1000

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
    blockCap = Math.max(
      1,
      Math.floor((profile.maxResults * DENSITY_SAFETY_FACTOR) / input.estimatedLogsPerBlock),
    )
    if (profile.unknownRangeLimit === true) {
      blockCap = Math.min(blockCap, UNKNOWN_RANGE_LIMIT_CHUNK_CAP)
    }
  } else {
    blockCap = DEFAULT_INITIAL_CHUNK_BLOCKS
  }
  blockCap = Math.max(1, Math.floor(blockCap))
  // Global hard cap: no chunk is ever larger than 1,000 blocks, even
  // when a provider declares no range/result cap at all.
  blockCap = Math.min(blockCap, MAX_CHUNK_BLOCKS)
  if (input.maxChunkBlocks !== undefined) {
    blockCap = Math.min(blockCap, Math.max(1, Math.floor(input.maxChunkBlocks)))
  }

  const chunks: LogChunk[] = []
  for (let start = fromBlock; start <= toBlock; start += blockCap) {
    chunks.push({ fromBlock: start, toBlock: Math.min(toBlock, start + blockCap - 1) })
  }
  if (chunks.length > maxCalls) {
    return { ok: false, reason: "call_budget_exceeded", callsNeeded: chunks.length, maxCalls }
  }
  return { ok: true, chunks }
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
