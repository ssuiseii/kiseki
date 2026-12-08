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
 * The dispatcher is provider-agnostic: it reads each candidate's declared
 * limit profile (limits.ts) and readiness scalars (weight,
 * earliestReadyAt, misconfigured, capability) and never branches on a
 * provider name. Chunks are planned lazily, per segment, from the
 * profile of the provider that will serve that segment — but every
 * chunk is capped at 10 blocks (locked, 8 Dec 2026), so a segment
 * claimed by a wide-chunk provider is still 10 blocks. Density (logs
 * per block, learned from finished chunks) feeds the planner as the
 * run goes on, and limit errors split a chunk in half and re-queue it.
 *
 * `-32009` is DEFERRED and not implemented here: beyond-ceiling items
 * fail on the existing pre-flight/fail-fast path (`-32602` with data
 * explaining the ceiling), before any quota is deducted.
 *
 * Single block ceiling (LOCKED by Veliona, 8 Dec 2026, supersedes the
 * 50-block-unfiltered / 10,000-block-filtered tiers): max 100 blocks
 * per `eth_getLogs` item, whether the filter has `address`/`topics`
 * or not. A 100-block item is chunked into 10 chunks of 10 blocks
 * (see `GETLOGS_CHUNK_BLOCKS` in planner.ts) and the chunks go to
 * ready providers. The log ceiling (100,000) and the call budget
 * (100, enough for 10 base calls plus limit-split retries) still
 * bound the item: a dense range can still hit them.
 */

import type { JsonRpcError } from "./types/jsonrpc.js"
import type { Logger } from "./types/logger.js"
import { silentLogger } from "./types/logger.js"
import type { ProviderAdapter } from "./adapter.js"
import { limitKindFor, type MethodLimitProfile } from "./limits.js"
import { planGetLogs, type LogChunk } from "./planner.js"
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
  /** True when fromBlock is older than the archive threshold. */
  needsArchive: boolean
  /** Per-attempt timeout (ms). Also the group deadline when no deadline given. */
  timeoutMs?: number
  /** Max parallel chunk attempts. Default 4. */
  concurrency?: number
  /**
   * Max upstream calls this item may spend. Default 100 — a 100-block
   * item needs 10 calls at 10 blocks per chunk, so 100 leaves ample
   * room for limit-split retries.
   */
  maxCalls?: number
  /**
   * Max blocks the item may span. Default 100 (locked by Veliona,
   * 8 Dec 2026), regardless of whether the filter is filtered.
   */
  maxBlocks?: number
  /** Max logs the item may return. Default 100,000 (UX-proposal default). */
  maxLogs?: number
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
/** Single `eth_getLogs` block ceiling (locked by Veliona, 8 Dec 2026). */
export const DEFAULT_MAX_BLOCKS = 100
const DEFAULT_MAX_LOGS = 100_000
const DEFAULT_MAX_WAIT_MS = 30_000

const hexBlock = (block: number): string => `0x${block.toString(16)}`

const clampRetryAfter = (ms: number): number => Math.min(30_000, Math.max(500, ms))

export async function dispatchGetLogs(
  options: DispatchGetLogsOptions,
): Promise<DispatchGetLogsResult> {
  const {
    chain,
    filter,
    fromBlock,
    toBlock,
    candidates,
    needsArchive,
  } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS
  // Single block ceiling (locked, 8 Dec 2026): 100 blocks whether the
  // filter is filtered or not — no filter distinction anywhere.
  const maxBlocks = options.maxBlocks ?? DEFAULT_MAX_BLOCKS
  const maxLogs = options.maxLogs ?? DEFAULT_MAX_LOGS
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const logger = options.logger ?? silentLogger
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))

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
  let failure: DispatchGetLogsResult | null = null

  const density = (): number | undefined =>
    finishedBlocks > 0 ? finishedLogs / finishedBlocks : undefined

  const coversMethod = (candidate: ChunkCandidate): boolean => {
    const capability = candidate.adapter.capability()
    if (needsArchive && !capability.archive) return false
    return capability.methods.some((pattern) =>
      pattern.endsWith("*")
        ? "eth_getLogs".startsWith(pattern.slice(0, -1))
        : pattern === "eth_getLogs",
    )
  }

  const eligible = (tried: ReadonlySet<string>): ChunkCandidate[] =>
    candidates.filter((candidate) => !tried.has(candidate.name) && coversMethod(candidate))

  const pickReady = (tried: ReadonlySet<string>): ChunkCandidate | undefined => {
    const ready = eligible(tried).filter(
      (candidate) =>
        candidate.adapter.misconfigured() === undefined &&
        candidate.adapter.weight() > 0 &&
        candidate.adapter.earliestReadyAt() <= now(),
    )
    ready.sort(
      (a, b) =>
        b.adapter.weight() - a.adapter.weight() ||
        a.adapter.earliestReadyAt() - b.adapter.earliestReadyAt(),
    )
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
        message: "all providers rate-limited",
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
        error: { code: -32008, message: "upstream is misconfigured", data: { chain, method: "eth_getLogs" } },
      })
      return
    }
    fail({
      ok: false,
      error: { code: -32006, message: "no healthy provider", data: { chain, method: "eth_getLogs" } },
    })
  }

  const claimNext = (): LogChunk | null => {
    if (failure !== null || nextBlock > toBlock) return null
    const candidate = pickReady(new Set())
    if (candidate === undefined) return null
    const plan = planGetLogs({
      fromBlock: nextBlock,
      toBlock,
      profile: candidate.profile,
      estimatedLogsPerBlock: density(),
      maxCalls: Math.max(0, maxCalls - callsUsed),
    })
    if (!plan.ok) {
      if (plan.reason === "call_budget_exceeded") {
        fail({
          ok: false,
          error: {
            code: -32602,
            message: "eth_getLogs range exceeds the Kiseki ceiling",
            data: {
              reason: "call_budget_exceeded",
              callsNeeded: plan.callsNeeded,
              maxCalls,
              maxBlocks,
              maxLogs,
            },
          },
        })
      } else {
        fail({
          ok: false,
          error: { code: -32602, message: "invalid eth_getLogs block range" },
        })
      }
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
      const params = [{ ...filter, fromBlock: hexBlock(chunk.fromBlock), toBlock: hexBlock(chunk.toBlock) }]
      const outcome = await candidate.adapter.attempt(
        {
          chain,
          items: [{ originalIndex: 0, id: 0, method: "eth_getLogs", params, historical: needsArchive }],
          needsArchive,
          idempotency: "READ",
          timeoutMs,
        },
        attemptCtx,
      )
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
          results.push(entry.result)
          finishedLogs += entry.result.length
          finishedBlocks += chunk.toBlock - chunk.fromBlock + 1
          return
        }
        case "unsupported":
          // Capability mismatch: this provider cannot serve the chunk.
          // Fail over to the next candidate (tried set already holds it).
          continue
        case "rate_limited":
        case "sick":
          // The pool already cooled this provider down; try the next one.
          continue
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
