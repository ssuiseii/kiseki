/**
 * The `eth_getLogs` dispatcher — parallel fan-out of chunks to ready providers.
 *
 * Locked behaviour (Veliona, 7 Dec 2026):
 *
 *  - Chunks are distributed one-per-provider in parallel — the same chunk
 *    is NEVER sent to all providers at once (that would burn quota for
 *    the same answer several times over).
 *  - Limit errors split the chunk; rate-limited/sick chunks fail over to
 *    the next ready provider; misconfigured providers are dropped for the
 *    request; domain errors fail the whole item.
 *  - Bounded wait: when no provider is ready, wait until the earliest
 *    `earliestReadyAt`, at most 30 seconds per chunk and within the group
 *    deadline — then fail fast (`-32005` + Retry-After) if still none
 *    ready, if no candidate exists at all, or if the call budget is
 *    exhausted.
 *
 * Fase A (11 Dec 2026) — supersedes the 8 Dec 2026 single
 * 100-block ceiling:
 *
 *  - Adaptive chunking: the planner sizes chunks from each provider's
 *    declared limits and the learned filter density (no fixed 10-block
 *    cap). Unfiltered maxima per chain: ethereum 50,
 *    polygon 60, base 450, arbitrum 1200, others 100 interim. Filtered
 *    (address OR topics) max range is 10,000 blocks, guarded by the
 *    log pre-flight below — the range ceiling alone never decides.
 *  - Three-layer log protection: (1) pre-flight estimate
 *    `range × density` rejects with `-32602 log_ceiling_exceeded`
 *    before any upstream call when history exists; a cold filter
 *    first sends ONE probe chunk (`min(100 blocks, range)`) to the
 *    widest ready provider and estimates from it (1 call, not 46–100);
 *    (2) early abort: after each chunk, if
 *    `finishedLogs + remainingBlocks × running P90 density > 100,000`,
 *    stop claiming new chunks; (3) the merger fail-hard check stays —
 *    pre-flight is an estimate, the merger is the truth.
 *  - Scheduler: 1 primary + standby, never fan-out to every idle
 *    provider. A provider whose `maxBlockRange` is under 5% of the
 *    total range is excluded from initial scheduling but stays as
 *    fallback (unless it is the only archive-eligible candidate).
 *    Hedging is ZERO — a slow chunk is never duplicated.
 *  - Latency scoring: candidates are ordered by normalized latency
 *    (ms per log/block) learned from previous requests, combined with
 *    credit weight. A slow provider is cooled down with exponential
 *    backoff (1–2–5–10 min) and re-enters via one small probe chunk.
 *  - Archive eligibility is per-candidate depth (`logsDepth` on the
 *    profile) against the chain head, not a global `needsArchive`
 *    boolean derived from the range width.
 *
 * `-32009` is DEFERRED and not implemented here: beyond-ceiling items
 * fail on the existing pre-flight/fail-fast path (`-32602` with data
 * explaining the ceiling), before any quota is deducted.
 */

import type { JsonRpcError } from "./types/jsonrpc.js"
import type { Logger } from "./types/logger.js"
import { silentLogger } from "./types/logger.js"
import type { ProviderAdapter } from "./adapter.js"
import { isDepthEligible, limitKindFor, type MethodLimitProfile } from "./limits.js"
import { chunkWidthFor, planGetLogs, MAX_CHUNK_BLOCKS, type LogChunk } from "./planner.js"
import { DensityHistory, filterFingerprint } from "./density.js"
import { LatencyTracker, SLOW_LATENCY_MULTIPLE } from "./latency.js"
import { mergeLogsChecked } from "./merger.js"

/** One candidate for a chunk: a live adapter plus its declared profile. */
export type ChunkCandidate = {
  name: string
  adapter: ProviderAdapter
  /** The candidate's `eth_getLogs` profile, or `null` (unknown limits). */
  profile: MethodLimitProfile | null
}

export type DispatchGetLogsOptions = {
  chain: string
  /** The client's filter, without fromBlock/toBlock (they are set per chunk). */
  filter: Record<string, unknown>
  fromBlock: number
  toBlock: number
  candidates: readonly ChunkCandidate[]
  /**
   * @deprecated Kept for call-site compatibility. Archive eligibility is
   * now decided per candidate from `head` + profile `logsDepth`; this
   * flag no longer routes anything.
   */
  needsArchive?: boolean
  /** Chain head, or `null`/`undefined` when unknown (depth cannot be judged). */
  head?: number | null
  /** Cross-request density history (defaults to a fresh in-memory one). */
  densityHistory?: DensityHistory
  /** Cross-request latency tracker (defaults to a fresh one). */
  latencyTracker?: LatencyTracker
  /** Per-attempt timeout (ms). Also the group deadline when no deadline given. */
  timeoutMs?: number
  /** Max parallel chunk attempts. Default 4. */
  concurrency?: number
  /**
   * Max upstream calls this item may spend. Default 100 (hard budget).
   * Initial planning targets 80 (`plannedCallsTarget`), leaving the
   * rest as reserve for limit-splits, retries, and 429 failover.
   */
  maxCalls?: number
  /**
   * Max blocks the item may span. Defaults are per-chain / filtered
   * (see `maxBlocksFor`): unfiltered ethereum 50, polygon 60,
   * base 450, arbitrum 1200, others 100 interim; filtered 10,000.
   */
  maxBlocks?: number
  /** Max logs the item may return. Default 100,000 (fail-hard). */
  maxLogs?: number
  /** Target calls for the initial plan (reserve stays for splits). Default 80. */
  plannedCallsTarget?: number
  /** Max wait per chunk for a provider to become ready. Default 30,000. */
  maxWaitMs?: number
  logger?: Logger
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export type DispatchGetLogsResult =
  | { ok: true; logs: unknown[] }
  | {
      ok: false
      error: JsonRpcError
      /** Milliseconds the client should wait before retrying, when known. */
      retryAfterMs?: number
    }

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_CONCURRENCY = 4
const DEFAULT_MAX_CALLS = 100
/**
 * Planned-call target for the initial plan: 80 of the 100-call hard
 * budget, leaving the 20 calls above the target in reserve for
 * limit-splits, retries, and 429 failover. The target bounds the
 * widest filtered range one provider can serve alone: a 10-block chunk
 * (a declared 10-block range cap, or an unmeasured provider's 10-block
 * cold start) covers 80 × 10 = 800 blocks, cold start included — the
 * probe covers 10 of them and 79 chunks cover the other 790. A
 * 101-block chunk (a declared 101-block range cap) covers 80 × 101 =
 * 8,080 blocks warm and consumes the whole target, so any split past
 * that draws on the 20-call reserve above it; cold start covers 8,079
 * (a 100-block probe plus 79 chunks of 101).
 */
const DEFAULT_PLANNED_CALLS_TARGET = 80
const DEFAULT_MAX_LOGS = 100_000
const DEFAULT_MAX_WAIT_MS = 30_000

/** Unfiltered maxima per chain, from measured densities. */
export const UNFILTERED_MAX_BLOCKS: Readonly<Record<string, number>> = {
  ethereum: 50,
  polygon: 60,
  base: 450,
  arbitrum: 1200,
  bsc: 100,
  optimism: 40,
  zksync: 100,
}

/** Interim unfiltered maximum for chains without measured density. */
export const DEFAULT_UNFILTERED_MAX_BLOCKS = 100

/** Filtered (address OR topics) range ceiling; the log pre-flight binds. */
export const FILTERED_MAX_BLOCKS = 10_000

/** @deprecated Kept for callers that imported the old single ceiling. */
export const DEFAULT_MAX_BLOCKS = 100

export const isFiltered = (filter: Record<string, unknown>): boolean =>
  (typeof filter.address === "string" && filter.address !== "") ||
  (Array.isArray(filter.topics) && filter.topics.length > 0)

export function maxBlocksFor(chain: string, filtered: boolean): number {
  if (filtered) return FILTERED_MAX_BLOCKS
  return UNFILTERED_MAX_BLOCKS[chain] ?? DEFAULT_UNFILTERED_MAX_BLOCKS
}

const hexBlock = (block: number): string => `0x${block.toString(16)}`

const clampRetryAfter = (ms: number): number => Math.min(30_000, Math.max(500, ms))

/** Effective chunk width of a candidate at the current density estimate. */
const effectiveChunkWidth = (
  candidate: ChunkCandidate,
  density: number | undefined,
): number => {
  // The planner's own sizing, so tiering and probe picks never judge a
  // candidate wider than any chunk the planner would actually emit:
  // the 1,000-block hard cap (and the 1,000-block cap for an
  // inconsistent range limit) apply here exactly as in planning.
  return chunkWidthFor(candidate.profile, density)
}

export async function dispatchGetLogs(
  options: DispatchGetLogsOptions,
): Promise<DispatchGetLogsResult> {
  const { chain, filter, fromBlock, candidates } = options
  const head = options.head ?? null
  let toBlock = options.toBlock
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS
  const plannedCallsTarget = options.plannedCallsTarget ?? DEFAULT_PLANNED_CALLS_TARGET
  const filtered = isFiltered(filter)
  const maxBlocks = options.maxBlocks ?? maxBlocksFor(chain, filtered)
  const maxLogs = options.maxLogs ?? DEFAULT_MAX_LOGS
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const logger = options.logger ?? silentLogger
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const densityHistory = options.densityHistory ?? new DensityHistory()
  const latencyTracker = options.latencyTracker ?? new LatencyTracker()
  const fingerprint = filterFingerprint(chain, filter)

  // A numeric toBlock past the known head names blocks that do not
  // exist yet. Some upstreams reject such a range outright, others
  // silently serve only up to the head, so the range is pinned to the
  // head here, once, before any planning — the same normalization for
  // every upstream, with no per-provider branch and no dependence on
  // which entry point called in. When the head is unknown there is
  // nothing to pin against, so the range passes through unchanged.
  // After pinning, a fromBlock past the head fails the range check
  // below with no upstream call.
  if (head !== null && toBlock > head) toBlock = head

  // Pre-flight ceiling (no quota deducted): the -32009 contract is
  // deferred, so beyond-ceiling items fail on the existing path.
  const rangeBlocks = toBlock - fromBlock + 1
  if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock) || rangeBlocks < 1) {
    return {
      ok: false,
      error: {
        code: -32602,
        message: "invalid eth_getLogs block range",
        data: { fromBlock, toBlock },
      },
    }
  }
  if (rangeBlocks > maxBlocks) {
    return {
      ok: false,
      error: {
        code: -32602,
        message: "eth_getLogs range exceeds the Kiseki ceiling",
        data: { reason: "range_too_large", rangeBlocks, maxBlocks, maxLogs, maxCalls },
      },
    }
  }

  const deadline = now() + timeoutMs
  const attemptCtx = { attempt: 0, logger, now }

  let nextBlock = fromBlock
  const pending: LogChunk[] = []
  const results: unknown[][] = []
  let callsUsed = 0
  let finishedLogs = 0
  let finishedBlocks = 0
  let splitCount = 0
  let failure: DispatchGetLogsResult | null = null

  const density = (): number | undefined =>
    finishedBlocks > 0 ? finishedLogs / finishedBlocks : undefined

  /** P90 density when enough samples exist, else the running mean. */
  const projectedDensity = (): number | undefined => {
    const estimate = densityHistory.estimate(fingerprint)
    if (estimate !== undefined && estimate.count >= 20) return estimate.p90
    return density()
  }

  const coversMethod = (candidate: ChunkCandidate): boolean => {
    const capability = candidate.adapter.capability()
    // Archive eligibility is depth vs head, not a boolean.
    if (head !== null) {
      const depth = candidate.profile?.logsDepth ?? capability.logsDepth
      if (!isDepthEligible(depth, head, fromBlock)) return false
    }
    return capability.methods.some((pattern) =>
      pattern.endsWith("*")
        ? "eth_getLogs".startsWith(pattern.slice(0, -1))
        : pattern === "eth_getLogs",
    )
  }

  const eligible = (tried: ReadonlySet<string>): ChunkCandidate[] =>
    candidates.filter((candidate) => !tried.has(candidate.name) && coversMethod(candidate))

  /**
   * Generic 5% rule: a provider whose maxBlockRange is
   * under 5% of the total range is excluded from initial scheduling but
   * stays as fallback — unless it is the only archive-eligible
   * candidate, or no candidate passes the rule at all.
   */
  const primaryTier = (list: readonly ChunkCandidate[]): ChunkCandidate[] => {
    // Width is judged at the sizing density (history first, running
    // mean second): with no finished chunk yet, density() is undefined
    // and every result-capped provider would wrongly measure as 10
    // blocks wide — the narrow-provider exclusion would never fire.
    const sizing = densityHistory.sizingDensity(fingerprint) ?? density()
    const passing = list.filter(
      (candidate) => effectiveChunkWidth(candidate, sizing) >= 0.05 * rangeBlocks,
    )
    if (passing.length > 0) return passing
    return [...list]
  }

  const sortCandidates = (list: ChunkCandidate[]): ChunkCandidate[] => {
    const scored = list.map((candidate) => ({
      candidate,
      latency: latencyTracker.score({ chain, provider: candidate.name, method: "eth_getLogs" }),
    }))
    // "Slow" is judged against the best measured latency for this
    // chain and method: a provider slower than that multiple has
    // proven itself slow. An unmeasured provider has proven nothing,
    // so it sorts exactly at the slow boundary — after every provider
    // proven fast, before every provider proven slow — giving a new
    // provider the chance to prove itself without jumping ahead of a
    // provider already known to be fast. The best is read from the
    // tracker for the whole chain and method, not just from the
    // candidates still in this list: on a failover pick the fast
    // provider that just failed is out of the list, and judging the
    // unknown against the remaining slowest provider instead would
    // sort it behind a provider already proven slow. With no measured
    // latency at all, every candidate is unknown and the
    // weight/readiness tie-breaks below decide, as before.
    const bestKnown = latencyTracker.bestScore(chain, "eth_getLogs")
    const unknownLatency =
      bestKnown === undefined ? Number.POSITIVE_INFINITY : bestKnown * SLOW_LATENCY_MULTIPLE
    scored.sort((a, b) => {
      const aLatency = a.latency ?? unknownLatency
      const bLatency = b.latency ?? unknownLatency
      if (aLatency !== bLatency) return aLatency - bLatency
      const weightDiff = b.candidate.adapter.weight() - a.candidate.adapter.weight()
      if (weightDiff !== 0) return weightDiff
      return a.candidate.adapter.earliestReadyAt() - b.candidate.adapter.earliestReadyAt()
    })
    return scored.map((entry) => entry.candidate)
  }

  /**
   * Candidates that can actually be picked right now: eligible, not
   * misconfigured, holding credit (weight above 0), past any park or
   * cooldown. Budget and width judgements must use this set, not the
   * wider eligible set — a parked or misconfigured provider's width
   * is not width the request can spend.
   */
  const readyCandidates = (tried: ReadonlySet<string>): ChunkCandidate[] =>
    eligible(tried).filter(
      (candidate) =>
        candidate.adapter.misconfigured() === undefined &&
        candidate.adapter.weight() > 0 &&
        candidate.adapter.earliestReadyAt() <= now() &&
        !latencyTracker.isCoolingDown(
          { chain, provider: candidate.name, method: "eth_getLogs" },
          now(),
        ),
    )

  const pickReady = (tried: ReadonlySet<string>): ChunkCandidate | undefined => {
    const ready = readyCandidates(tried)
    if (ready.length === 0) return undefined
    const primary = primaryTier(ready)
    const sortedPrimary = sortCandidates(primary)
    if (sortedPrimary.length > 0) return sortedPrimary[0]
    return sortCandidates(ready)[0]
  }

  /** Widest ready candidate, for the cold-filter probe (ignores 5% tier). */
  const pickWidestReady = (tried: ReadonlySet<string>): ChunkCandidate | undefined => {
    const ready = readyCandidates(tried)
    if (ready.length === 0) return undefined
    const sizing = densityHistory.sizingDensity(fingerprint) ?? density()
    ready.sort((a, b) => effectiveChunkWidth(b, sizing) - effectiveChunkWidth(a, sizing))
    return ready[0]
  }

  const earliestReadyMs = (tried: ReadonlySet<string>): number | undefined => {
    let earliest: number | undefined
    for (const candidate of eligible(tried)) {
      if (candidate.adapter.misconfigured() !== undefined) continue
      const at = candidate.adapter.earliestReadyAt()
      if (earliest === undefined || at < earliest) earliest = at
    }
    return earliest
  }

  const fail = (result: DispatchGetLogsResult): void => {
    if (failure === null) failure = result
  }

  const failRateLimited = (retryAfterMs?: number): void => {
    fail({
      ok: false,
      error: {
        code: -32005,
        message: `all providers for eth_getLogs on ${chain} are rate-limited`,
        data: { chain, method: "eth_getLogs" },
      },
      ...(retryAfterMs === undefined ? {} : { retryAfterMs: clampRetryAfter(retryAfterMs) }),
    })
  }

  /**
   * The final answer when no candidate can ever serve this chunk: -32006
   * when nothing is left to try, -32008 when everything left is
   * misconfigured (waiting cannot fix a bad apikey or url_template).
   */
  const failNoCandidate = (tried: ReadonlySet<string>): void => {
    const remaining = eligible(tried)
    if (
      remaining.length > 0 &&
      remaining.every((candidate) => candidate.adapter.misconfigured() !== undefined)
    ) {
      fail({
        ok: false,
        error: { code: -32008, message: `providers for eth_getLogs on ${chain} are misconfigured`, data: { chain, method: "eth_getLogs" } },
      })
      return
    }
    fail({
      ok: false,
      error: { code: -32006, message: `no healthy provider for eth_getLogs on ${chain} right now`, data: { chain, method: "eth_getLogs" } },
    })
  }

  const logChunk = (
    candidate: ChunkCandidate,
    chunk: LogChunk,
    logs: number,
    durationMs: number,
  ): void => {
    const blocks = chunk.toBlock - chunk.fromBlock + 1
    logger.info("eth_getLogs chunk", {
      chain,
      provider: candidate.name,
      fromBlock: chunk.fromBlock,
      toBlock: chunk.toBlock,
      blocks,
      logs,
      ms: durationMs,
      density: blocks > 0 ? logs / blocks : 0,
      callsUsed,
      splitCount,
    })
  }

  /**
   * Early abort (layer 2): after each finished chunk, project the total
   * with the running P90 density. Past the ceiling, stop claiming new
   * chunks — in-flight chunks (at most `concurrency`) may still land,
   * but their results are discarded with the failure.
   */
  const checkEarlyAbort = (): boolean => {
    const remainingBlocks = Math.max(0, toBlock - nextBlock + 1) +
      pending.reduce((sum, chunk) => sum + (chunk.toBlock - chunk.fromBlock + 1), 0)
    if (remainingBlocks === 0) return false
    const projected = projectedDensity()
    if (projected === undefined) return false
    if (finishedLogs + remainingBlocks * projected > maxLogs) {
      fail({
        ok: false,
        error: {
          code: -32602,
          message: "eth_getLogs range exceeds the Kiseki ceiling",
          data: {
            reason: "log_ceiling_exceeded",
            estimatedLogs: Math.round(finishedLogs + remainingBlocks * projected),
            maxLogs,
            rangeBlocks,
            density: projected,
            source: "early_abort",
          },
        },
      })
      return true
    }
    return false
  }

  /**
   * Layer 1 — pre-flight log estimate. With history, reject before any
   * upstream call. Without history, send ONE probe chunk to the widest
   * ready provider and estimate from it; a cold rejection costs 1 call.
   * Returns false when the request must stop (failure already set).
   */
  const runPreflight = async (): Promise<boolean> => {
    // Planned-call budget, checked before any upstream call (the cold
    // probe included): when even the widest eligible candidate needs
    // more calls than the planned target allows, the range cannot be
    // served within budget however the chunks are sized. Widths are
    // optimistic where density is unknown — a result-capped provider
    // with no density history may still prove wide enough once the
    // probe measures it — so this rejects only provably unservable
    // ranges; the per-claim check below enforces the budget against
    // the widest candidate that is actually ready to be picked.
    const budget = Math.min(maxCalls, plannedCallsTarget)
    const budgetSizing = densityHistory.sizingDensity(fingerprint) ?? density()
    const budgetEligible = eligible(new Set())
    if (budgetEligible.length > 0) {
      const widest = Math.max(
        ...budgetEligible.map((candidate) =>
          chunkWidthFor(candidate.profile, budgetSizing, MAX_CHUNK_BLOCKS),
        ),
      )
      const callsNeeded = Math.ceil(rangeBlocks / Math.max(1, widest))
      if (callsNeeded > budget) {
        fail({
          ok: false,
          error: {
            code: -32602,
            message: "eth_getLogs range exceeds the Kiseki ceiling",
            data: {
              reason: "call_budget_exceeded",
              callsNeeded,
              plannedCallsTarget,
              maxCalls,
              maxBlocks,
              maxLogs,
            },
          },
        })
        return false
      }
    }
    const sizing = densityHistory.sizingDensity(fingerprint) ?? density()
    if (sizing !== undefined) {
      const estimatedLogs = rangeBlocks * sizing
      if (estimatedLogs > maxLogs) {
        fail({
          ok: false,
          error: {
            code: -32602,
            message: "eth_getLogs range exceeds the Kiseki ceiling",
            data: {
              reason: "log_ceiling_exceeded",
              estimatedLogs: Math.round(estimatedLogs),
              maxLogs,
              rangeBlocks,
              density: sizing,
              source: "history",
            },
          },
        })
        return false
      }
      return true
    }
    // Cold filter: one probe chunk, min(100 blocks, range), to the
    // widest ready provider. No ready candidate → skip the probe and
    // let the worker flow (bounded wait) handle it.
    if (rangeBlocks <= 1) return true
    const tried = new Set<string>()
    let probeBlocks = Math.min(100, rangeBlocks)
    // The chain's unfiltered density, when an earlier unfiltered
    // request measured it: a filtered probe can only be sparser, so
    // sizing the probe from the unfiltered figure keeps it inside a
    // result-capped provider's cap on a dense chain instead of
    // failing the probe deterministically and wasting the call. The
    // density narrowing only applies to result-capped providers; a
    // declared range cap narrows the probe directly below.
    const unfilteredDensity = densityHistory.sizingDensity(filterFingerprint(chain, {}))
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = pickWidestReady(tried)
      if (candidate === undefined) return true
      tried.add(candidate.name)
      const profile = candidate.profile
      const resultCapped =
        (profile?.maxBlockRange === null || profile?.maxBlockRange === undefined) &&
        profile?.maxResults !== null &&
        profile?.maxResults !== undefined
      // A declared range cap binds the probe too: sending a 100-block
      // probe to a provider that only serves 10 burns calls on a
      // rejection the profile already predicts, and the halve-and-retry
      // below never re-tries the same candidate, so the calls are lost
      // with no density learned. A range-capped provider is therefore
      // probed with one chunk it can actually serve.
      const probeWidth = Math.min(
        probeBlocks,
        resultCapped && unfilteredDensity !== undefined
          ? chunkWidthFor(profile, unfilteredDensity)
          : Number.POSITIVE_INFINITY,
        profile?.maxBlockRange ?? Number.POSITIVE_INFINITY,
      )
      const probe: LogChunk = {
        fromBlock,
        toBlock: Math.min(toBlock, fromBlock + probeWidth - 1),
      }
      if (callsUsed >= maxCalls) return true
      callsUsed += 1
      const startedAt = now()
      const outcome = await candidate.adapter.attempt(
        {
          chain,
          items: [
            {
              originalIndex: 0,
              id: 0,
              method: "eth_getLogs",
              params: [{ ...filter, fromBlock: hexBlock(probe.fromBlock), toBlock: hexBlock(probe.toBlock) }],
              historical: head !== null && head - fromBlock > 128,
            },
          ],
          needsArchive: false,
          idempotency: "READ",
          timeoutMs,
        },
        attemptCtx,
      )
      const durationMs = Math.max(0, now() - startedAt)
      if (outcome.kind === "success" || outcome.kind === "domain_error") {
        const entry = outcome.entries[0]
        if (entry !== undefined && entry.ok && Array.isArray(entry.result)) {
          const logs = entry.result.length
          const blocks = probe.toBlock - probe.fromBlock + 1
          const probeDensity = logs / blocks
          densityHistory.record(fingerprint, probeDensity)
          latencyTracker.record(
            { chain, provider: candidate.name, method: "eth_getLogs" },
            durationMs,
            logs,
            blocks,
            now(),
          )
          logChunk(candidate, probe, logs, durationMs)
          const estimatedLogs = rangeBlocks * probeDensity
          if (estimatedLogs > maxLogs) {
            fail({
              ok: false,
              error: {
                code: -32602,
                message: "eth_getLogs range exceeds the Kiseki ceiling",
                data: {
                  reason: "log_ceiling_exceeded",
                  estimatedLogs: Math.round(estimatedLogs),
                  maxLogs,
                  rangeBlocks,
                  density: probeDensity,
                  source: "probe",
                  probeBlocks: blocks,
                  probeLogs: logs,
                },
              },
            })
            return false
          }
          results.push(entry.result)
          finishedLogs += logs
          finishedBlocks += blocks
          nextBlock = probe.toBlock + 1
          return true
        }
        if (entry !== undefined && !entry.ok) {
          const limit = limitKindFor(candidate.profile, entry.error)
          if (limit !== null && probeBlocks > 1) {
            // Probe too wide for this provider: halve and retry once
            // or twice with the next candidate.
            probeBlocks = Math.max(1, Math.floor(probeBlocks / 2))
            continue
          }
          // A genuine domain answer on the probe: fall through to the
          // worker flow, which fails the item the same way.
          return true
        }
      }
      // rate_limited / sick / misconfigured / unsupported: the probe
      // taught us nothing — fall through to the worker flow.
      return true
    }
    return true
  }

  if (!(await runPreflight())) return failure!

  const claimNext = (): LogChunk | null => {
    if (failure !== null || nextBlock > toBlock) return null
    const candidate = pickReady(new Set())
    if (candidate === undefined) return null
    // A probe-due candidate gets one small chunk first (recovery probe).
    const probeDue = latencyTracker.isProbeDue({
      chain,
      provider: candidate.name,
      method: "eth_getLogs",
    })
    // Budget check against the widest ready candidate, not the one
    // picked for this chunk: a narrow pick (a recovery probe capped at
    // 10 blocks, a result-capped provider at high density) must not
    // fail a range that a wider candidate could still serve inside
    // the planned budget. Ready, not merely eligible: a parked,
    // misconfigured, or cooling-down provider cannot be picked, so
    // its width must not make an unservable range look servable and
    // burn calls before failing. The chunk itself is still sized by
    // the picked candidate below.
    const sizing = densityHistory.sizingDensity(fingerprint) ?? density()
    const widest = Math.max(
      ...readyCandidates(new Set()).map((entry) =>
        chunkWidthFor(entry.profile, sizing, MAX_CHUNK_BLOCKS),
      ),
    )
    const remainingBlocks = toBlock - nextBlock + 1
    const callsNeeded = Math.ceil(remainingBlocks / Math.max(1, widest))
    const plannedRemaining = Math.min(maxCalls, plannedCallsTarget) - callsUsed
    if (callsNeeded > plannedRemaining) {
      fail({
        ok: false,
        error: {
          code: -32602,
          message: "eth_getLogs range exceeds the Kiseki ceiling",
          data: {
            reason: "call_budget_exceeded",
            callsNeeded,
            plannedCallsTarget,
            maxCalls,
            maxBlocks,
            maxLogs,
          },
        },
      })
      return null
    }
    const plan = planGetLogs({
      fromBlock: nextBlock,
      toBlock,
      profile: candidate.profile,
      estimatedLogsPerBlock: sizing,
      maxCalls: Number.MAX_SAFE_INTEGER,
      ...(probeDue ? { maxChunkBlocks: 10 } : {}),
    })
    if (!plan.ok) {
      fail({
        ok: false,
        error: { code: -32602, message: "invalid eth_getLogs block range" },
      })
      return null
    }
    const chunk = plan.chunks[0]!
    nextBlock = chunk.toBlock + 1
    return chunk
  }

  const processChunk = async (initial: LogChunk): Promise<void> => {
    let chunk = initial
    const tried = new Set<string>()
    let waitedMs = 0
    for (;;) {
      if (failure !== null) return
      const candidate = pickReady(tried)
      if (candidate === undefined) {
        // No ready candidate: either none can ever serve this chunk, or
        // one will recover — bounded wait, then fail fast.
        const earliest = earliestReadyMs(tried)
        if (earliest === undefined || eligible(tried).length === 0) {
          failNoCandidate(tried)
          return
        }
        const waitMs = Math.min(earliest - now(), maxWaitMs - waitedMs, deadline - now())
        if (waitMs <= 0) {
          failRateLimited(Math.max(0, earliest - now()))
          return
        }
        waitedMs += waitMs
        await sleep(waitMs)
        continue
      }
      if (callsUsed >= maxCalls) {
        fail({
          ok: false,
          error: {
            code: -32602,
            message: "eth_getLogs range exceeds the Kiseki ceiling",
            data: { reason: "call_budget_exceeded", callsNeeded: callsUsed + 1, maxCalls, maxBlocks, maxLogs },
          },
        })
        return
      }
      callsUsed += 1
      tried.add(candidate.name)
      const key = { chain, provider: candidate.name, method: "eth_getLogs" }
      const wasProbeDue = latencyTracker.isProbeDue(key)
      const params = [{ ...filter, fromBlock: hexBlock(chunk.fromBlock), toBlock: hexBlock(chunk.toBlock) }]
      const startedAt = now()
      const outcome = await candidate.adapter.attempt(
        {
          chain,
          items: [{ originalIndex: 0, id: 0, method: "eth_getLogs", params, historical: head !== null && head - fromBlock > 128 }],
          needsArchive: false,
          idempotency: "READ",
          timeoutMs,
        },
        attemptCtx,
      )
      const durationMs = Math.max(0, now() - startedAt)
      switch (outcome.kind) {
        case "success":
        case "domain_error": {
          const entry = outcome.entries[0]
          if (entry === undefined) {
            fail({
              ok: false,
              error: { code: -32603, message: "provider returned no entry for eth_getLogs" },
            })
            return
          }
          if (!entry.ok) {
            const limit = limitKindFor(candidate.profile, entry.error)
            if (limit !== null) {
              splitCount += 1
              logger.warn("eth_getLogs limit split", {
                chain,
                provider: candidate.name,
                fromBlock: chunk.fromBlock,
                toBlock: chunk.toBlock,
                limit,
                splitCount,
              })
              if (chunk.fromBlock === chunk.toBlock) {
                // Cannot split further: the provider's own error is the answer.
                fail({ ok: false, error: entry.error })
                return
              }
              const mid = Math.floor((chunk.fromBlock + chunk.toBlock) / 2)
              pending.unshift(
                { fromBlock: chunk.fromBlock, toBlock: mid },
                { fromBlock: mid + 1, toBlock: chunk.toBlock },
              )
              return
            }
            // A genuine domain answer: final, no failover (passthrough).
            fail({ ok: false, error: entry.error })
            return
          }
          if (!Array.isArray(entry.result)) {
            fail({
              ok: false,
              error: { code: -32603, message: "provider returned a non-array eth_getLogs result" },
            })
            return
          }
          const blocks = chunk.toBlock - chunk.fromBlock + 1
          const logs = entry.result.length
          densityHistory.record(fingerprint, blocks > 0 ? logs / blocks : 0)
          const bestBefore = wasProbeDue
            ? latencyTracker.bestScore(chain, "eth_getLogs", candidate.name)
            : undefined
          latencyTracker.record(key, durationMs, logs, blocks, now(), {
            probe: wasProbeDue,
          })
          if (wasProbeDue) {
            const normalized = LatencyTracker.normalizedMs(durationMs, logs, blocks)
            latencyTracker.noteProbeResult(
              key,
              bestBefore === undefined || normalized <= bestBefore * 2,
              now(),
            )
          }
          logChunk(candidate, chunk, logs, durationMs)
          results.push(entry.result)
          finishedLogs += logs
          finishedBlocks += blocks
          if (checkEarlyAbort()) return
          return
        }
        case "unsupported":
          // Capability mismatch: this provider cannot serve the chunk.
          // Fail over to the next candidate (tried set already holds it).
          continue
        case "rate_limited":
        case "sick": {
          // Transient: the pool already cooled this provider down.
          // Fail over while another candidate remains eligible. When
          // this was the last eligible candidate, the chunk is not
          // unservable — the provider recovers at `retryAtMs` — so
          // bounded-wait for that recovery and retry the same
          // candidate, exactly as the no-ready-candidate path above
          // waits instead of failing. Keeping the candidate in the
          // tried set here would fail the chunk outright with
          // -32006 the first time a sole provider rate-limits
          // mid-request, however short the park.
          if (eligible(tried).length > 0) continue
          const waitMs = Math.min(
            outcome.retryAtMs - now(),
            maxWaitMs - waitedMs,
            deadline - now(),
          )
          if (waitMs <= 0) {
            failRateLimited(Math.max(0, outcome.retryAtMs - now()))
            return
          }
          waitedMs += waitMs
          await sleep(waitMs)
          tried.delete(candidate.name)
          continue
        }
        case "misconfigured":
          // Dropped for this request; the tried set already holds it.
          continue
        case "ambiguous":
          // Cannot happen for a READ item; treat defensively as final.
          fail({ ok: false, error: { code: -32007, message: "broadcast state unknown" } })
          return
      }
    }
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure !== null) return
      const task = pending.shift() ?? claimNext()
      if (task === null) {
        if (pending.length === 0 && nextBlock > toBlock) return
        // No chunk claimed because no candidate is ready yet: wait for the
        // earliest one (bounded, shared deadline), then try again.
        const earliest = earliestReadyMs(new Set())
        if (earliest === undefined) {
          failNoCandidate(new Set())
          return
        }
        const waitMs = Math.min(earliest - now(), maxWaitMs, deadline - now())
        if (waitMs <= 0) {
          failRateLimited(Math.max(0, earliest - now()))
          return
        }
        await sleep(waitMs)
        continue
      }
      await processChunk(task)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  if (failure !== null) return failure
  const merged = mergeLogsChecked(results, maxLogs)
  if (!merged.ok) {
    return {
      ok: false,
      error: {
        code: -32602,
        message: "eth_getLogs range exceeds the Kiseki ceiling",
        data: { reason: "log_ceiling_exceeded", total: merged.total, maxLogs, maxBlocks, maxCalls },
      },
    }
  }
  return { ok: true, logs: merged.logs }
}
