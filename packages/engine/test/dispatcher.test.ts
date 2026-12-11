import { describe, expect, test } from "vitest"
import {
  DensityHistory,
  LatencyTracker,
  dispatchGetLogs,
  filterFingerprint,
  silentLogger,
  type ChunkCandidate,
  type MethodLimitProfile,
  type ProviderAdapter,
  type ProviderOutcome,
} from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"

const alchemyProfile = ALCHEMY_LIMITS[0]!
const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }
const ankrProfile = ankrLimits(FULL)[0]!

type FakeBehaviour = (params: Record<string, unknown>) => ProviderOutcome

const hexBlock = (n: number): string => `0x${n.toString(16)}`

/** One log per block, blockNumber/logIndex hex, deterministic hash. */
const logsFor = (from: number, to: number): unknown[] => {
  const logs: unknown[] = []
  for (let block = from; block <= to; block += 1) {
    logs.push({
      blockNumber: hexBlock(block),
      logIndex: "0x0",
      transactionHash: `0x${block.toString(16).padStart(64, "0")}`,
      address: "0x0000000000000000000000000000000000000001",
    })
  }
  return logs
}

/** Two logs per block (logIndex 0x0 and 0x1), for early-abort tests. */
const logsFor2 = (from: number, to: number): unknown[] => {
  const logs: unknown[] = []
  for (let block = from; block <= to; block += 1) {
    for (let i = 0; i < 2; i += 1) {
      logs.push({
        blockNumber: hexBlock(block),
        logIndex: `0x${i}`,
        transactionHash: `0x${(block * 2 + i).toString(16).padStart(64, "0")}`,
        address: "0x0000000000000000000000000000000000000001",
      })
    }
  }
  return logs
}

const makeAdapter = (
  name: string,
  behaviour: FakeBehaviour,
  opts: { weight?: number | (() => number); readyAt?: number | (() => number); misconfigured?: boolean } = {},
): { adapter: ProviderAdapter; calls: Record<string, unknown>[][] } => {
  const calls: Record<string, unknown>[][] = []
  const adapter: ProviderAdapter = {
    name,
    provider: name,
    capability: () => ({ methods: ["eth_*"], logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }),
    limits: () => [],
    weight: () => (typeof opts.weight === "function" ? opts.weight() : (opts.weight ?? 1)),
    earliestReadyAt: () =>
      typeof opts.readyAt === "function" ? opts.readyAt() : (opts.readyAt ?? 0),
    misconfigured: () => (opts.misconfigured === true ? { untilMs: Number.POSITIVE_INFINITY } : undefined),
    attempt: async (group) => {
      const params = group.items[0]!.params[0] as Record<string, unknown>
      calls.push([params])
      return behaviour(params)
    },
  }
  return { adapter, calls }
}

const successWith = (logs: unknown[]): ProviderOutcome => ({
  kind: "success",
  entries: [{ originalIndex: 0, ok: true, result: logs }],
})

const candidate = (
  name: string,
  adapter: ProviderAdapter,
  profile: MethodLimitProfile | null,
): ChunkCandidate => ({ name, adapter, profile })

const base = {
  chain: "ethereum",
  filter: {},
  fromBlock: 0,
  toBlock: 99,
  needsArchive: false,
  timeoutMs: 30_000,
  logger: silentLogger,
  now: () => 0,
}

/** Chunk ranges the mock was actually asked for, in block order. */
const chunkRanges = (calls: Record<string, unknown>[][]): [number, number][] =>
  calls
    .map((call) => call[0]!)
    .map((params) => [
      Number.parseInt(String(params.fromBlock), 16),
      Number.parseInt(String(params.toBlock), 16),
    ] as [number, number])
    .sort((a, b) => a[0] - b[0])

describe("dispatchGetLogs", () => {
  test("100 unfiltered blocks on base: one cold-probe chunk covers the range", async () => {
    // Fase A: no history → one probe chunk (min(100 blocks, range)) to the
    // widest ready provider; it returns 1 log/block, so the estimate
    // (100 logs) passes and the probe itself is the whole answer.
    const { adapter, calls } = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      chain: "base",
      filter: {},
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 4,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(100)
    expect((result.logs[0] as { blockNumber: string }).blockNumber).toBe("0x0")
    expect((result.logs[99] as { blockNumber: string }).blockNumber).toBe("0x63")
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 99]])
  })

  test("100 filtered blocks: one cold-probe chunk covers the range", async () => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter: { address: "0x0000000000000000000000000000000000000001" },
      candidates: [candidate("ankr", adapter, ankrProfile)],
      concurrency: 4,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(100)
    expect((result.logs[99] as { blockNumber: string }).blockNumber).toBe("0x63")
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 99]])
  })

  test("a limit error splits the chunk and the halves succeed", async () => {
    let attempts = 0
    const { adapter } = makeAdapter("ankr", (params) => {
      attempts += 1
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      if (to - from + 1 > 5) {
        return {
          kind: "domain_error",
          entries: [
            {
              originalIndex: 0,
              ok: false,
              error: { code: -32200, message: "query exceeds max results 10000, retry with the range 0-4" },
              final: true,
            },
          ],
        }
      }
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 19,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      concurrency: 2,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(20)
    // Probe (1) + two 10-block chunks (2) + four 5-block halves (4).
    expect(attempts).toBe(7)
  })

  test("a rate-limited chunk fails over to the next ready provider", async () => {
    const first = makeAdapter("first", () => ({ kind: "rate_limited", retryAtMs: 60_000 }))
    const second = makeAdapter("second", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [
        candidate("first", first.adapter, alchemyProfile),
        candidate("second", second.adapter, ankrProfile),
      ],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(second.calls.length).toBeGreaterThan(0)
  })

  test("a domain error fails the whole item and is passed through verbatim", async () => {
    const second = makeAdapter("second", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const first = makeAdapter("first", () => ({
      kind: "domain_error",
      entries: [
        {
          originalIndex: 0,
          ok: false,
          error: { code: -32602, message: "toBlock is in the future" },
          final: true,
        },
      ],
    }))
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [
        candidate("first", first.adapter, alchemyProfile),
        candidate("second", second.adapter, ankrProfile),
      ],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toEqual({ code: -32602, message: "toBlock is in the future" })
    expect(second.calls).toHaveLength(0)
  })

  test("bounded wait: a provider recovering in 2s is waited for, not failed", async () => {
    let clock = 0
    const readyAt = 2000
    const { adapter } = makeAdapter(
      "slow",
      (params) => {
        const from = Number.parseInt(String(params.fromBlock), 16)
        const to = Number.parseInt(String(params.toBlock), 16)
        return successWith(logsFor(from, to))
      },
      { weight: () => (clock >= readyAt ? 1 : 0), readyAt: () => readyAt },
    )
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [candidate("slow", adapter, alchemyProfile)],
      concurrency: 1,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(clock).toBe(2000)
  })

  test("bounded wait: a provider recovering after 30s fails fast with -32005", async () => {
    let clock = 0
    const readyAt = 60_000
    const { adapter } = makeAdapter("slow", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    }, { weight: () => (clock >= readyAt ? 1 : 0), readyAt: () => readyAt })
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [candidate("slow", adapter, alchemyProfile)],
      concurrency: 1,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32005)
    expect(result.retryAfterMs).toBeLessThanOrEqual(30_000)
    expect(clock).toBeLessThanOrEqual(30_000)
  })

  test("no candidate at all fails fast with -32006, without waiting", async () => {
    let slept = 0
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [],
      concurrency: 1,
      sleep: async (ms) => {
        slept += ms
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32006)
    expect(slept).toBe(0)
  })

  test("101 unfiltered blocks on ethereum fail pre-flight with -32602, no calls made", async () => {
    const { adapter, calls } = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter: {},
      fromBlock: 0,
      toBlock: 100,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as {
      reason: string
      rangeBlocks: number
      maxBlocks: number
      maxLogs: number
      maxCalls: number
    }
    expect(data).toEqual({
      reason: "range_too_large",
      rangeBlocks: 101,
      maxBlocks: 50,
      maxLogs: 100_000,
      maxCalls: 100,
    })
    expect(calls).toHaveLength(0)
  })

  test("10,001 filtered blocks fail pre-flight with -32602, no calls made", async () => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter: { topics: ["0x0000000000000000000000000000000000000000000000000000000000000001"] },
      fromBlock: 0,
      toBlock: 10_000,
      candidates: [candidate("ankr", adapter, ankrProfile)],
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as {
      reason: string
      rangeBlocks: number
      maxBlocks: number
      maxLogs: number
      maxCalls: number
    }
    expect(data).toEqual({
      reason: "range_too_large",
      rangeBlocks: 10_001,
      maxBlocks: 10_000,
      maxLogs: 100_000,
      maxCalls: 100,
    })
    expect(calls).toHaveLength(0)
  })

  test("call budget exceeded fails pre-flight with -32602", async () => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      if (to - from + 1 > 5) {
        return {
          kind: "domain_error",
          entries: [
            {
              originalIndex: 0,
              ok: false,
              error: { code: -32200, message: "query exceeds max results 10000" },
              final: true,
            },
          ],
        }
      }
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      // Filtered: the unfiltered ethereum ceiling (50 blocks) must not
      // be what rejects this — the call budget must.
      filter: { address: "0x0000000000000000000000000000000000000001" },
      toBlock: 99,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      maxCalls: 3,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; callsNeeded: number; maxCalls: number }
    expect(data.reason).toBe("call_budget_exceeded")
    // 100 blocks at 10 blocks per chunk need 10 calls.
    expect(data.callsNeeded).toBe(10)
    expect(data.maxCalls).toBe(3)
    // The cold probe spent 1 call before planning hit the budget.
    expect(calls).toHaveLength(1)
  })

  test("pre-flight log ceiling with history rejects before any call", async () => {
    const filter = { address: "0x0000000000000000000000000000000000000001" }
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 200)
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 999,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      densityHistory: history,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; source: string; estimatedLogs: number }
    expect(data.reason).toBe("log_ceiling_exceeded")
    expect(data.source).toBe("history")
    expect(data.estimatedLogs).toBe(200_000)
    expect(calls).toHaveLength(0)
  })

  test("early abort stops after the first chunk when density jumps", async () => {
    // History says 0.1 logs/block (estimate 10 logs, passes pre-flight),
    // but the chunks actually return 2 logs/block: after the first
    // 10-block chunk, 20 + 90 × 2 = 200 > maxLogs 150 → fail fast.
    const filter = { address: "0x0000000000000000000000000000000000000001" }
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 0.1)
    const { adapter, calls } = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor2(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 99,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      densityHistory: history,
      maxLogs: 150,
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; source: string }
    expect(data.reason).toBe("log_ceiling_exceeded")
    expect(data.source).toBe("early_abort")
    expect(calls).toHaveLength(1)
  })

  test("5% rule: a narrow provider is excluded from initial scheduling", async () => {
    // 1,000 filtered blocks: Alchemy's 10-block width is under 5% of the
    // range, Ankr's density-sized width is far above it — so only Ankr
    // is scheduled, Alchemy stays as fallback and is never called.
    const filter = { address: "0x0000000000000000000000000000000000000001" }
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 1)
    const narrow = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const wide = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 999,
      candidates: [
        candidate("alchemy", narrow.adapter, alchemyProfile),
        candidate("ankr", wide.adapter, ankrProfile),
      ],
      densityHistory: history,
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(1000)
    expect(wide.calls).toHaveLength(1)
    expect(narrow.calls).toHaveLength(0)
  })

  test("latency scoring: the faster provider is picked first", async () => {
    const filter = { address: "0x0000000000000000000000000000000000000001" }
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 1)
    const tracker = new LatencyTracker()
    // Slow: 500 ms for 10 logs = 50 ms/log. Fast: 100 ms for 100 logs
    // = 1 ms/log. Neither is slow enough to trigger a cooldown.
    tracker.record({ chain: "ethereum", provider: "slow", method: "eth_getLogs" }, 500, 10, 10, 0)
    tracker.record({ chain: "ethereum", provider: "fast", method: "eth_getLogs" }, 100, 100, 10, 0)
    const slow = makeAdapter("slow", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const fast = makeAdapter("fast", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("slow", slow.adapter, ankrProfile),
        candidate("fast", fast.adapter, ankrProfile),
      ],
      densityHistory: history,
      latencyTracker: tracker,
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(fast.calls).toHaveLength(1)
    expect(slow.calls).toHaveLength(0)
  })
})

describe("dispatchGetLogs toBlock clamping to head", () => {
  // The range is pinned to the known head in pre-flight, before any
  // planning, so every upstream sees the same range. A fixed head of
  // 20 keeps the numbers small; the mock returns one log per block.
  const runClamp = async (fromBlock: number, toBlock: number, head?: number) => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      fromBlock,
      toBlock,
      ...(head === undefined ? {} : { head }),
      candidates: [candidate("ankr", adapter, ankrProfile)],
      concurrency: 4,
    })
    return { result, calls }
  }

  test("a toBlock past the head is clamped to the head", async () => {
    const { result, calls } = await runClamp(0, 100, 20)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(21)
    expect(chunkRanges(calls)).toEqual([[0, 20]])
  })

  test("a toBlock equal to the head is left alone", async () => {
    const { result, calls } = await runClamp(0, 20, 20)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(21)
    expect(chunkRanges(calls)).toEqual([[0, 20]])
  })

  test("a toBlock below the head is left alone", async () => {
    const { result, calls } = await runClamp(0, 10, 20)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(11)
    expect(chunkRanges(calls)).toEqual([[0, 10]])
  })

  test("a fromBlock past the head fails -32602 with no upstream call", async () => {
    const { result, calls } = await runClamp(100, 100, 20)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    expect(result.error.data).toEqual({ fromBlock: 100, toBlock: 20 })
    expect(calls).toHaveLength(0)
  })

  test("an unknown head leaves the range untouched", async () => {
    const { result, calls } = await runClamp(0, 40)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(41)
    expect(chunkRanges(calls)).toEqual([[0, 40]])
  })
})
