import { describe, expect, test } from "vitest"
import {
  DensityHistory,
  LatencyTracker,
  dispatchGetLogs,
  filterFingerprint,
  silentLogger,
  supportsMethod,
  type ChunkCandidate,
  type MethodLimitProfile,
  type ProviderAdapter,
  type ProviderOutcome,
} from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"
import { drpcLimits } from "../../providers/drpc/src/limits.js"
import { defaults as blockscoutDefaults } from "../../providers/blockscout/src/defaults.js"
import { defaults as bsctraceDefaults } from "../../providers/bsctrace/src/defaults.js"

const alchemyProfile = ALCHEMY_LIMITS[0]!
const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }
const ankrProfile = ankrLimits(FULL)[0]!
const drpcProfile = drpcLimits(FULL)[0]!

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

/**
 * The Alchemy limit error, verbatim: a range over 10 blocks is refused.
 * A mock that answers a 100-block probe from Alchemy is wrong — the real
 * provider never would — so every Alchemy mock here enforces the cap.
 */
const alchemyLimitError = (): ProviderOutcome => ({
  kind: "domain_error",
  entries: [
    {
      originalIndex: 0,
      ok: false,
      error: {
        code: -32600,
        message:
          "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Upgrade to PAYG for expanded block range.",
      },
      final: true,
    },
  ],
})

/** An Alchemy mock that serves 10-block ranges and refuses anything wider. */
const makeAlchemyAdapter = (
  name = "alchemy",
): { adapter: ProviderAdapter; calls: Record<string, unknown>[][] } =>
  makeAdapter(name, (params) => {
    const from = Number.parseInt(String(params.fromBlock), 16)
    const to = Number.parseInt(String(params.toBlock), 16)
    if (to - from + 1 > 10) return alchemyLimitError()
    return successWith(logsFor(from, to))
  })

/** A drpc mock that serves 101-block ranges and refuses anything wider. */
const makeDrpcAdapter = (
  name = "drpc",
  maxBlocks = 101,
): { adapter: ProviderAdapter; calls: Record<string, unknown>[][] } =>
  makeAdapter(name, (params) => {
    const from = Number.parseInt(String(params.fromBlock), 16)
    const to = Number.parseInt(String(params.toBlock), 16)
    if (to - from + 1 > maxBlocks) {
      return {
        kind: "domain_error",
        entries: [
          {
            originalIndex: 0,
            ok: false,
            error: { code: 35, message: "ranges over 100 blocks are not supported on free plan" },
            final: true,
          },
        ],
      }
    }
    return successWith(logsFor(from, to))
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
  test("100 unfiltered blocks on base: the probe is one 10-block chunk, then nine more", async () => {
    // Alchemy only serves 10 blocks per call, so the cold probe is a
    // 10-block chunk — never the 100-block probe a mock without the
    // limit would answer. The probe returns 1 log/block, the estimate
    // (100 logs) passes, and the remaining 90 blocks follow in 10-block
    // chunks: 10 calls in total.
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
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
    expect(calls).toHaveLength(10)
    expect(chunkRanges(calls)).toEqual([
      [0, 9],
      [10, 19],
      [20, 29],
      [30, 39],
      [40, 49],
      [50, 59],
      [60, 69],
      [70, 79],
      [80, 89],
      [90, 99],
    ])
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

  test("bounded wait: a sole provider rate-limited mid-chunk is waited for and retried", async () => {
    let clock = 0
    let attempts = 0
    const { adapter } = makeAdapter("only", (params) => {
      attempts += 1
      // The cold-filter probe takes the first attempt; the chunk
      // attempt is the one that must wait out the park.
      if (attempts <= 2) return { kind: "rate_limited", retryAtMs: 2000 }
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [candidate("only", adapter, alchemyProfile)],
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
    expect(attempts).toBeGreaterThan(1)
  })

  test("bounded wait: a sole provider rate-limited past the wait budget fails with -32005", async () => {
    let clock = 0
    const { adapter } = makeAdapter("only", () => ({
      kind: "rate_limited",
      retryAtMs: 60_000,
    }))
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 9,
      candidates: [candidate("only", adapter, alchemyProfile)],
      concurrency: 1,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32005)
    expect(clock).toBeLessThanOrEqual(30_000)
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
      return successWith(logsFor(from, to))
    })
    // Known density 964 logs/block sizes Ankr chunks at 7 blocks, so
    // 100 blocks need 15 calls — provably over a 3-call budget before
    // any upstream call is spent.
    const filter = { address: "0x0000000000000000000000000000000000000001" }
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 964)
    const result = await dispatchGetLogs({
      ...base,
      // Filtered: the unfiltered ethereum ceiling (50 blocks) must not
      // be what rejects this — the call budget must.
      filter,
      toBlock: 99,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      densityHistory: history,
      maxCalls: 3,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; callsNeeded: number; maxCalls: number }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(15)
    expect(data.maxCalls).toBe(3)
    expect(calls).toHaveLength(0)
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

describe("dispatchGetLogs with the real drpc profile", () => {
  const filter = { address: "0x0000000000000000000000000000000000000001" }
  const historyWithDensity = (density: number): DensityHistory => {
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), density)
    return history
  }

  test("202 filtered blocks become two 101-block chunks", async () => {
    const { adapter, calls } = makeDrpcAdapter("drpc")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 201,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(202)
    expect(calls).toHaveLength(2)
    expect(chunkRanges(calls)).toEqual([
      [0, 100],
      [101, 201],
    ])
  })

  test("filtered 10,000 blocks fail pre-flight: 100 calls needed, 80 allowed, 0 burned", async () => {
    const { adapter, calls } = makeDrpcAdapter("drpc")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9999,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as {
      reason: string
      callsNeeded: number
      plannedCallsTarget: number
      maxCalls: number
    }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(100)
    expect(data.plannedCallsTarget).toBe(80)
    expect(data.maxCalls).toBe(100)
    expect(calls).toHaveLength(0)
  })

  test("warm limit: 8,080 filtered blocks serve in exactly 80 calls, 8,181 are refused", async () => {
    const served = makeDrpcAdapter("drpc")
    const ok = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 8079,
      candidates: [candidate("drpc", served.adapter, drpcProfile)],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.logs).toHaveLength(8080)
    expect(served.calls).toHaveLength(80)

    const refused = makeDrpcAdapter("drpc")
    const no = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 8180,
      candidates: [candidate("drpc", refused.adapter, drpcProfile)],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.error.code).toBe(-32602)
    const data = no.error.data as { reason: string; callsNeeded: number }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(81)
    expect(refused.calls).toHaveLength(0)
  })

  test("cold limit: 8,079 blocks serve in 80 calls (100-block probe + 79 chunks)", async () => {
    const { adapter, calls } = makeDrpcAdapter("drpc")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 8078,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(8079)
    expect(calls).toHaveLength(80)
    // The probe is 100 blocks, not a full 101-block chunk.
    expect(chunkRanges(calls)[0]).toEqual([0, 99])
    expect(chunkRanges(calls)[79]).toEqual([7978, 8078])
  })

  test("cold 8,080 blocks fail after the probe: the 80th chunk has no call left", async () => {
    const { adapter, calls } = makeDrpcAdapter("drpc")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 8079,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; callsNeeded: number }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(80)
    // Only the probe burned a call; the budget failure is detected in
    // planning, before the next chunk is sent.
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 99]])
  })

  test("zero-density history widens chunks: 999 empty blocks serve in one call", async () => {
    // A filter whose sampled chunks returned no logs has a measured
    // density of 0. That is evidence the result cap does not bind, so
    // chunks widen to the global cap instead of pinning at the
    // 10-block cold start (which would need 100 calls here).
    const { adapter, calls } = makeAdapter("ankr", () => successWith([]))
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 998,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      densityHistory: historyWithDensity(0),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(0)
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 998]])
  })

  test("budget is judged at the widest candidate, not the narrow pick", async () => {
    // Alchemy (10-block chunks, higher weight, picked first) would
    // need 90 chunks for 900 blocks — over the planned target of 80.
    // Ankr at density 1 needs 1 chunk, so the range fits the planned
    // budget and must serve instead of failing on the narrow pick.
    const alchemy = makeAlchemyAdapter("alchemy")
    const alchemyWeighted = { ...alchemy.adapter, weight: () => 10 }
    const ankr = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 899,
      candidates: [
        candidate("alchemy", alchemyWeighted, alchemyProfile),
        candidate("ankr", ankr.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(900)
  })

  test("a parked wide candidate does not make an unservable range look servable", async () => {
    // Ankr is wide at density 1 but holds no credit (weight 0), so it
    // cannot be picked. Only Alchemy is ready, at 10 blocks per chunk:
    // 900 blocks need 90 calls, over the planned target of 80. The
    // budget must be judged at the widest ready width and fail before
    // any upstream call, not at the parked provider's width.
    const alchemy = makeAlchemyAdapter("alchemy")
    const ankr = makeAdapter(
      "ankr",
      (params) => {
        const from = Number.parseInt(String(params.fromBlock), 16)
        const to = Number.parseInt(String(params.toBlock), 16)
        return successWith(logsFor(from, to))
      },
      { weight: 0 },
    )
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 899,
      candidates: [
        candidate("alchemy", alchemy.adapter, alchemyProfile),
        candidate("ankr", ankr.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as {
      reason: string
      callsNeeded: number
      plannedCallsTarget: number
    }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(90)
    expect(data.plannedCallsTarget).toBe(80)
    expect(alchemy.calls).toHaveLength(0)
    expect(ankr.calls).toHaveLength(0)
  })

  test("5% rule: drpc is excluded from initial scheduling when Ankr is present", async () => {
    // 3,000 filtered blocks: drpc's 101-block width is under 5% of the
    // range, Ankr's density-sized width is far above it — so only Ankr
    // is scheduled and drpc is never called.
    const drpc = makeDrpcAdapter("drpc")
    const ankr = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 2999,
      candidates: [
        candidate("drpc", drpc.adapter, drpcProfile),
        candidate("ankr", ankr.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(3000)
    expect(ankr.calls).toHaveLength(3)
    expect(drpc.calls).toHaveLength(0)
  })

  test("probe halving: a too-wide drpc probe retries halved on the next candidate", async () => {
    // The drpc mock refuses ranges over 60 blocks; the 100-block probe
    // fails there, halves to 50, and the next candidate (Ankr) serves
    // the halved probe.
    const drpc = makeDrpcAdapter("drpc", 60)
    const ankr = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 99,
      candidates: [
        candidate("drpc", drpc.adapter, drpcProfile),
        candidate("ankr", ankr.adapter, ankrProfile),
      ],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(100)
    expect(drpc.calls).toHaveLength(2)
    expect(chunkRanges(ankr.calls)).toEqual([[0, 49]])
  })

  test("probe halving with a single drpc candidate burns one call, then splits recover", async () => {
    // One candidate means the halved probe has nobody to retry on, so
    // the probe costs one call and teaches nothing — but the item still
    // succeeds: the worker splits the 101-block chunk until it fits.
    const { adapter, calls } = makeDrpcAdapter("drpc", 60)
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 100,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(101)
    expect(calls).toHaveLength(4)
    expect(chunkRanges(calls)).toEqual([
      [0, 99],
      [0, 100],
      [0, 50],
      [51, 100],
    ])
  })
})

describe("dispatchGetLogs pre-flight call budget", () => {
  const filter = { address: "0x0000000000000000000000000000000000000001" }
  const historyWithDensity = (density: number): DensityHistory => {
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), density)
    return history
  }

  test("Alchemy-only 900 filtered blocks are refused pre-flight: 90 calls needed, 0 burned", async () => {
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 899,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as {
      reason: string
      callsNeeded: number
      plannedCallsTarget: number
      maxCalls: number
    }
    expect(data).toEqual({
      reason: "call_budget_exceeded",
      callsNeeded: 90,
      plannedCallsTarget: 80,
      maxCalls: 100,
      maxBlocks: 10_000,
      maxLogs: 100_000,
    })
    expect(calls).toHaveLength(0)
  })

  test("warm limit: 800 Alchemy blocks serve in exactly 80 calls, 810 are refused", async () => {
    const served = makeAlchemyAdapter("alchemy")
    const ok = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 799,
      candidates: [candidate("alchemy", served.adapter, alchemyProfile)],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.logs).toHaveLength(800)
    expect(served.calls).toHaveLength(80)

    const refused = makeAlchemyAdapter("alchemy")
    const no = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 809,
      candidates: [candidate("alchemy", refused.adapter, alchemyProfile)],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(no.ok).toBe(false)
    if (no.ok) return
    expect(no.error.code).toBe(-32602)
    const data = no.error.data as { reason: string; callsNeeded: number }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(81)
    expect(refused.calls).toHaveLength(0)
  })

  test("cold limit: 800 Alchemy blocks serve in 80 calls (10-block probe + 79 chunks)", async () => {
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 799,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(800)
    expect(calls).toHaveLength(80)
    expect(chunkRanges(calls)[0]).toEqual([0, 9])
    expect(chunkRanges(calls)[79]).toEqual([790, 799])
  })

  test("cold 810 Alchemy blocks are refused pre-flight, 0 calls burned", async () => {
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 809,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    const data = result.error.data as { reason: string; callsNeeded: number }
    expect(data.reason).toBe("call_budget_exceeded")
    expect(data.callsNeeded).toBe(81)
    expect(calls).toHaveLength(0)
  })
})

describe("dispatchGetLogs unknown-latency ordering", () => {
  const filter = { address: "0x0000000000000000000000000000000000000001" }
  const historyWithDensity = (density: number): DensityHistory => {
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), density)
    return history
  }
  const key = (provider: string) => ({ chain: "ethereum", provider, method: "eth_getLogs" })
  const serving = (params: Record<string, unknown>): ProviderOutcome => {
    const from = Number.parseInt(String(params.fromBlock), 16)
    const to = Number.parseInt(String(params.toBlock), 16)
    return successWith(logsFor(from, to))
  }

  /** Fast at 1 ms/log, slow at 100 ms/log — slow enough to sort last, fast enough to never cool down. */
  const trackerWithFastAndSlow = (): LatencyTracker => {
    const tracker = new LatencyTracker()
    tracker.record(key("fast"), 100, 100, 10, 0)
    tracker.record(key("slow"), 1000, 10, 10, 0)
    return tracker
  }

  test("order is known-fast, then unknown, then known-slow", async () => {
    const fast = makeAdapter("fast", () => ({ kind: "rate_limited", retryAtMs: 60_000 }))
    const unknown = makeAdapter("unknown", serving)
    const slow = makeAdapter("slow", serving)
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("slow", slow.adapter, ankrProfile),
        candidate("unknown", unknown.adapter, ankrProfile),
        candidate("fast", fast.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      latencyTracker: trackerWithFastAndSlow(),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(fast.calls).toHaveLength(1)
    expect(unknown.calls).toHaveLength(1)
    expect(slow.calls).toHaveLength(0)
  })

  test("when fast and unknown both fail, the known-slow provider still serves", async () => {
    const fast = makeAdapter("fast", () => ({ kind: "rate_limited", retryAtMs: 60_000 }))
    const unknown = makeAdapter("unknown", () => ({ kind: "rate_limited", retryAtMs: 60_000 }))
    const slow = makeAdapter("slow", serving)
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("slow", slow.adapter, ankrProfile),
        candidate("unknown", unknown.adapter, ankrProfile),
        candidate("fast", fast.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      latencyTracker: trackerWithFastAndSlow(),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(fast.calls).toHaveLength(1)
    expect(unknown.calls).toHaveLength(1)
    expect(slow.calls).toHaveLength(1)
  })

  test("all unknown: the highest weight wins", async () => {
    const w1 = makeAdapter("w1", serving, { weight: 1 })
    const w3 = makeAdapter("w3", serving, { weight: 3 })
    const w2 = makeAdapter("w2", serving, { weight: 2 })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("w1", w1.adapter, ankrProfile),
        candidate("w2", w2.adapter, ankrProfile),
        candidate("w3", w3.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(w3.calls).toHaveLength(1)
    expect(w1.calls).toHaveLength(0)
    expect(w2.calls).toHaveLength(0)
  })

  test("all unknown with equal weight: the earliest-ready provider wins", async () => {
    const r300 = makeAdapter("r300", serving, { readyAt: 300 })
    const r100 = makeAdapter("r100", serving, { readyAt: 100 })
    const r200 = makeAdapter("r200", serving, { readyAt: 200 })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("r300", r300.adapter, ankrProfile),
        candidate("r200", r200.adapter, ankrProfile),
        candidate("r100", r100.adapter, ankrProfile),
      ],
      densityHistory: historyWithDensity(1),
      concurrency: 1,
      now: () => 500,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(r100.calls).toHaveLength(1)
    expect(r200.calls).toHaveLength(0)
    expect(r300.calls).toHaveLength(0)
  })
})

describe("dispatchGetLogs cold probe respects the result cap", () => {
  const filter = { address: "0x0000000000000000000000000000000000000001" }

  test("unfiltered density 200 logs/block narrows the Ankr probe to 35 blocks", async () => {
    // floor(10,000 * 0.7 / 200) = 35: on a dense chain a 100-block
    // probe would deterministically exceed the result cap, so the
    // probe is sized from the unfiltered density instead.
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", {}), 200)
    const { adapter, calls } = makeAdapter("ankr", () => successWith([]))
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 99,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      densityHistory: history,
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(0)
    // The probe returns no logs, so the measured density for this
    // filter is 0 and the remaining 65 blocks widen into one chunk.
    expect(calls).toHaveLength(2)
    expect(chunkRanges(calls)).toEqual([
      [0, 34],
      [35, 99],
    ])
  })

  test("a range-capped probe is not narrowed by unfiltered density", async () => {
    // drpc declares a 101-block range cap, so its probe is 100 blocks
    // whatever the unfiltered density says — the density narrowing
    // only applies to result-capped providers.
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", {}), 200)
    const { adapter, calls } = makeDrpcAdapter("drpc")
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 99,
      candidates: [candidate("drpc", adapter, drpcProfile)],
      densityHistory: history,
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 99]])
  })

  test("without unfiltered density the Ankr probe stays 100 blocks", async () => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 99,
      candidates: [candidate("ankr", adapter, ankrProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(100)
    expect(calls).toHaveLength(1)
    expect(chunkRanges(calls)).toEqual([[0, 99]])
  })
})

describe("dispatchGetLogs latency cooldown", () => {
  const filter = { address: "0x0000000000000000000000000000000000000001" }
  const key = (provider: string) => ({ chain: "ethereum", provider, method: "eth_getLogs" })

  test("a sole slow provider never cools down", async () => {
    // One provider cannot be slow "compared to the best" — it IS the
    // best — so even 5-second chunks keep it serving.
    let clock = 0
    const tracker = new LatencyTracker()
    const { adapter } = makeAdapter("only", (params) => {
      clock += 5000
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 1)
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 29,
      candidates: [candidate("only", adapter, alchemyProfile)],
      densityHistory: history,
      latencyTracker: tracker,
      concurrency: 1,
      now: () => clock,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(30)
    expect(tracker.score(key("only"))).toBe(500)
    expect(tracker.isCoolingDown(key("only"), clock)).toBe(false)
    expect(tracker.isProbeDue(key("only"))).toBe(false)
  })

  test("a pure 429 never records latency and never cools the provider down", async () => {
    const tracker = new LatencyTracker()
    const first = makeAdapter("first", () => ({ kind: "rate_limited", retryAtMs: 60_000 }))
    const second = makeAdapter("second", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const history = new DensityHistory()
    history.record(filterFingerprint("ethereum", filter), 1)
    const result = await dispatchGetLogs({
      ...base,
      filter,
      fromBlock: 0,
      toBlock: 9,
      candidates: [
        candidate("first", first.adapter, alchemyProfile),
        candidate("second", second.adapter, ankrProfile),
      ],
      densityHistory: history,
      latencyTracker: tracker,
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(10)
    expect(first.calls).toHaveLength(1)
    // Latency is only recorded on a finished chunk (success or domain
    // answer); a rate limit teaches the tracker nothing.
    expect(tracker.score(key("first"))).toBeUndefined()
    expect(tracker.isCoolingDown(key("first"), 0)).toBe(false)
    expect(tracker.score(key("second"))).toBeDefined()
  })
})

describe("dispatchGetLogs clamp and 5% with the real Alchemy profile", () => {
  test("a toBlock past the head is clamped, then served in 10-block chunks", async () => {
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
    const result = await dispatchGetLogs({
      ...base,
      chain: "ethereum",
      filter: {},
      fromBlock: 0,
      toBlock: 100,
      head: 20,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(21)
    expect((result.logs[20] as { blockNumber: string }).blockNumber).toBe("0x14")
    expect(calls).toHaveLength(3)
    expect(chunkRanges(calls)).toEqual([
      [0, 9],
      [10, 19],
      [20, 20],
    ])
  })

  test("a fromBlock past the head fails -32602 with no upstream call", async () => {
    const { adapter, calls } = makeAlchemyAdapter("alchemy")
    const result = await dispatchGetLogs({
      ...base,
      chain: "ethereum",
      filter: {},
      fromBlock: 100,
      toBlock: 100,
      head: 20,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32602)
    expect(result.error.data).toEqual({ fromBlock: 100, toBlock: 20 })
    expect(calls).toHaveLength(0)
  })
})

describe("explorer providers are never eth_getLogs candidates", () => {
  test("every Blockscout and BSCTrace default instance declares no eth_getLogs coverage", () => {
    const instances = [
      ...Object.values(blockscoutDefaults.chains).flat(),
      ...Object.values(bsctraceDefaults.chains).flat(),
    ]
    expect(instances.length).toBeGreaterThan(0)
    for (const instance of instances) {
      expect(supportsMethod(instance.methods, "eth_getLogs")).toBe(false)
    }
  })

  test("a Blockscout-shaped candidate fails fast with -32006, 0 calls", async () => {
    const { adapter, calls } = makeAdapter("blockscout", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    // The capability is the real shape: only the explorer's own
    // method family, no eth_* coverage at all.
    adapter.capability = () => ({
      methods: ["blockscout_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })
    const result = await dispatchGetLogs({
      ...base,
      filter: {},
      fromBlock: 0,
      toBlock: 9,
      candidates: [candidate("blockscout", adapter, null)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32006)
    expect(calls).toHaveLength(0)
  })

  test("a BSCTrace-shaped candidate fails fast with -32006, 0 calls", async () => {
    const { adapter, calls } = makeAdapter("bsctrace", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    adapter.capability = () => ({
      methods: ["bsctrace_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })
    const result = await dispatchGetLogs({
      ...base,
      chain: "bsc",
      filter: {},
      fromBlock: 0,
      toBlock: 9,
      candidates: [candidate("bsctrace", adapter, null)],
      concurrency: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(-32006)
    expect(calls).toHaveLength(0)
  })
})
