import { describe, expect, test } from "vitest"
import {
  dispatchGetLogs,
  silentLogger,
  type ChunkCandidate,
  type MethodLimitProfile,
  type ProviderAdapter,
  type ProviderOutcome,
} from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"

const alchemyProfile = ALCHEMY_LIMITS[0]!
const ankrProfile = ankrLimits(false)[0]!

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

const makeAdapter = (
  name: string,
  behaviour: FakeBehaviour,
  opts: { weight?: number | (() => number); readyAt?: number | (() => number); misconfigured?: boolean } = {},
): { adapter: ProviderAdapter; calls: Record<string, unknown>[][] } => {
  const calls: Record<string, unknown>[][] = []
  const adapter: ProviderAdapter = {
    name,
    provider: name,
    capability: () => ({ methods: ["eth_*"], archive: true }),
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

const tenChunksOfTen = [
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
] as [number, number][]

describe("dispatchGetLogs", () => {
  test("100 unfiltered blocks fan out into exactly 10 chunks of 10 blocks", async () => {
    const { adapter, calls } = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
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
    expect(chunkRanges(calls)).toEqual(tenChunksOfTen)
  })

  test("100 filtered blocks fan out into exactly 10 chunks of 10 blocks", async () => {
    // Ankr's profile would allow far wider chunks (10,000 results /
    // density); the fixed 10-block cap applies to it too.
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
    expect(calls).toHaveLength(10)
    expect(chunkRanges(calls)).toEqual(tenChunksOfTen)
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
    expect(attempts).toBeGreaterThan(2)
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

  test("101 unfiltered blocks fail pre-flight with -32602, no calls made", async () => {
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
      maxBlocks: 100,
      maxLogs: 100_000,
      maxCalls: 100,
    })
    expect(calls).toHaveLength(0)
  })

  test("101 filtered blocks fail pre-flight with -32602, no calls made", async () => {
    const { adapter, calls } = makeAdapter("ankr", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      filter: { topics: ["0x0000000000000000000000000000000000000000000000000000000000000001"] },
      fromBlock: 0,
      toBlock: 100,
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
      rangeBlocks: 101,
      maxBlocks: 100,
      maxLogs: 100_000,
      maxCalls: 100,
    })
    expect(calls).toHaveLength(0)
  })

  test("call budget exceeded fails pre-flight with -32602", async () => {
    const { adapter, calls } = makeAdapter("alchemy", (params) => {
      const from = Number.parseInt(String(params.fromBlock), 16)
      const to = Number.parseInt(String(params.toBlock), 16)
      return successWith(logsFor(from, to))
    })
    const result = await dispatchGetLogs({
      ...base,
      toBlock: 99,
      candidates: [candidate("alchemy", adapter, alchemyProfile)],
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
    expect(calls).toHaveLength(0)
  })
})
