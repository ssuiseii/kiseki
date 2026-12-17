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
 * Chunk sizing, in order (Fase A — supersedes the 8 Dec 2026
 * fixed 10-block cap, which made the adaptive formula below dead code):
 *
 *  1. A declared `maxBlockRange` caps the chunk directly (Alchemy: 10).
 *  2. Otherwise a declared `maxResults` caps it through the density
 *     estimate: `floor(maxResults * 0.7 / logsPerBlock)` (Ankr: 10,000
 *     results). The 0.7 safety factor is an interim guess with no
 *     statistical foundation yet: it targets 70% of the
 *     provider result cap per chunk. Once P90 density per chunk window
 *     is measured, it is replaced by `floor(maxResults / P90_density)`.
 *  3. With no estimate at all the start is conservative: 10 blocks — the
 *     measured unfiltered Ankr start that passed twice on all chains.
 *  4. No chunk is ever larger than `MAX_CHUNK_BLOCKS` (1,000 blocks,
 *     global hard cap — in particular for providers with no measured
 *     range/result cap at all, e.g. Validation Cloud Polygon).
 *  5. When the profile flags `unknownRangeLimit`, density-derived chunks
 *     are additionally capped at 1,000 blocks — a conservative bound
 *     (1,000 blocks passed on all chains in Ankr range probes), not a
 *     measured threshold, and never presented as one.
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

/** Safety factor on the provider result cap (interim guess, no statistical foundation yet). */
export const DENSITY_SAFETY_FACTOR = 0.7

/** Global hard cap on one chunk, whatever the provider declares. */
export const MAX_CHUNK_BLOCKS = 1000

/** Conservative chunk when nothing is known about the range or density. */
export const DEFAULT_INITIAL_CHUNK_BLOCKS = 10

/**
 * Conservative cap for density-derived chunks when the provider's
 * block-range limit is unknown/inconsistent.
 */
export const UNKNOWN_RANGE_LIMIT_CHUNK_CAP = 1000

/**
 * One chunk's width for a provider at a density estimate — the same
 * sizing `planGetLogs` uses for the whole range, exposed so the
 * dispatcher can size a single chunk (probe, tiering, budget
 * pre-flight) consistently with the planner instead of re-deriving
 * it. The rules, in order:
 *
 *  1. A declared `maxBlockRange` caps the chunk directly.
 *  2. Otherwise a declared `maxResults` caps it through the density
 *     estimate: `floor(maxResults * 0.7 / logsPerBlock)`, additionally
 *     capped at 1,000 blocks when the profile flags
 *     `unknownRangeLimit`.
 *  3. With no estimate at all the start is `unknownDensityWidth`
 *     (default 10 blocks — the measured unfiltered Ankr start).
 *  4. No chunk is ever larger than `MAX_CHUNK_BLOCKS` (1,000 blocks).
 *
 * Pass a larger `unknownDensityWidth` only for an optimistic bound
 * (a pre-flight check that must reject solely ranges no candidate
 * could serve however the chunks are sized): there the unknown case
 * assumes the widest the planner would ever emit.
 */
export const chunkWidthFor = (
  profile: MethodLimitProfile | null,
  estimatedLogsPerBlock?: number,
  unknownDensityWidth: number = DEFAULT_INITIAL_CHUNK_BLOCKS,
): number => {
  let blockCap: number
  if (profile?.maxBlockRange !== null && profile?.maxBlockRange !== undefined) {
    blockCap = profile.maxBlockRange
  } else if (
    profile?.maxResults !== null &&
    profile?.maxResults !== undefined &&
    estimatedLogsPerBlock !== undefined
  ) {
    // A measured density of exactly 0 is evidence, not ignorance: the
    // sampled chunks returned no logs, so the result cap does not bind
    // and the chunk may go to the global cap. Treating 0 as unknown
    // would pin empty filters at the 10-block start forever. A later
    // dense stretch is still handled by limit-error splitting.
    blockCap =
      estimatedLogsPerBlock > 0
        ? Math.max(
            1,
            Math.floor((profile.maxResults * DENSITY_SAFETY_FACTOR) / estimatedLogsPerBlock),
          )
        : MAX_CHUNK_BLOCKS
    if (profile.unknownRangeLimit === true) {
      blockCap = Math.min(blockCap, UNKNOWN_RANGE_LIMIT_CHUNK_CAP)
    }
  } else {
    blockCap = unknownDensityWidth
  }
  blockCap = Math.max(1, Math.floor(blockCap))
  // Global hard cap: no chunk is ever larger than 1,000 blocks, even
  // when a provider declares no range/result cap at all.
  return Math.min(blockCap, MAX_CHUNK_BLOCKS)
}

export function planGetLogs(input: PlanGetLogsInput): PlanGetLogsResult {
  const { fromBlock, toBlock, profile } = input
  const maxCalls = input.maxCalls ?? 100
  const rangeBlocks = toBlock - fromBlock + 1
  if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock) || rangeBlocks < 1) {
    return { ok: false, reason: "invalid_range", callsNeeded: 0, maxCalls }
  }

  let blockCap = chunkWidthFor(profile, input.estimatedLogsPerBlock)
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
