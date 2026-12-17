import { describe, expect, test } from "vitest"
import { planGetLogs, type MethodLimitProfile } from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"

const alchemy = ALCHEMY_LIMITS[0]!
const FULL = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }
const ankr = ankrLimits(FULL)[0]!

/** A drpc profile with the measured limits: 101 blocks, 20,000 results. */
const drpc: MethodLimitProfile = {
  method: "eth_getLogs",
  maxBlockRange: 101,
  maxResults: 20000,
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
}

describe("planGetLogs", () => {
  test("Alchemy: 100 blocks become 10 chunks of 10", () => {
    const plan = planGetLogs({ fromBlock: 100, toBlock: 199, profile: alchemy })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(10)
    expect(plan.chunks[0]).toEqual({ fromBlock: 100, toBlock: 109 })
    expect(plan.chunks[9]).toEqual({ fromBlock: 190, toBlock: 199 })
  })

  test("Ankr dense unfiltered: 10-block start, no estimate needed", () => {
    const plan = planGetLogs({ fromBlock: 0, toBlock: 99, profile: ankr })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(10)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 9 })
  })

  test("Ankr with a measured zero density: chunks widen to the 1,000-block cap", () => {
    // Density 0 is a measurement (sampled chunks returned no logs),
    // not a missing estimate: the result cap does not bind, so the
    // chunk goes to the global cap instead of the 10-block start.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 999,
      profile: ankr,
      estimatedLogsPerBlock: 0,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(1)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 999 })
  })

  test("Ankr dense with an estimate: result cap binds through density", () => {
    // 9,638 logs in 10 blocks ≈ 964 logs/block → floor(10000 * 0.7 / 964) = 7.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 99,
      profile: ankr,
      estimatedLogsPerBlock: 964,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(15)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 6 })
    expect(plan.chunks[14]).toEqual({ fromBlock: 98, toBlock: 99 })
  })

  test("Ankr filtered with a low estimate: density chunk capped at 1,000 blocks", () => {
    // Adaptive chunking (Fase A): floor(10000 * 0.7 / 1) = 7,000 blocks,
    // capped by the 1,000-block hard cap — so 1,000 blocks become 1 chunk.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 999,
      profile: ankr,
      estimatedLogsPerBlock: 1,
      maxCalls: 100,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(1)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 999 })
  })

  test("drpc profile: no engine change, chunks follow the declared limits", () => {
    // Declaring the profile is still enough — no engine code change —
    // and a declared maxBlockRange caps the chunk directly: 101
    // blocks, not the old fixed 10-block cap.
    const plan = planGetLogs({ fromBlock: 0, toBlock: 99, profile: drpc })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(1)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 99 })
    const two = planGetLogs({ fromBlock: 0, toBlock: 201, profile: drpc })
    expect(two.ok).toBe(true)
    if (!two.ok) return
    expect(two.chunks).toHaveLength(2)
    expect(two.chunks[0]).toEqual({ fromBlock: 0, toBlock: 100 })
    expect(two.chunks[1]).toEqual({ fromBlock: 101, toBlock: 201 })
    const big = planGetLogs({ fromBlock: 0, toBlock: 2499, profile: drpc, maxCalls: 300 })
    expect(big.ok).toBe(true)
    if (!big.ok) return
    expect(big.chunks).toHaveLength(25)
    expect(big.chunks[0]).toEqual({ fromBlock: 0, toBlock: 100 })
    expect(big.chunks[24]).toEqual({ fromBlock: 2424, toBlock: 2499 })
  })

  test("drpc profile: 10,000 blocks need 100 calls at 101 blocks each", () => {
    // ceil(10,000 / 101) = 100: the 80-call planned target cannot serve
    // it, so the planner reports the count instead of planning.
    const plan = planGetLogs({ fromBlock: 0, toBlock: 9999, profile: drpc, maxCalls: 80 })
    expect(plan.ok).toBe(false)
    if (plan.ok) return
    expect(plan.reason).toBe("call_budget_exceeded")
    expect(plan.callsNeeded).toBe(100)
    expect(plan.maxCalls).toBe(80)
  })

  test("drpc profile: the result cap never widens a range-capped chunk", () => {
    // 20,000 results at 1 log/block would allow a 14,000-block chunk
    // through density, but the declared 101-block range cap binds first.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 999,
      profile: drpc,
      estimatedLogsPerBlock: 1,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(10)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 100 })
  })

  test("unknown profile: conservative 10-block start", () => {
    const plan = planGetLogs({ fromBlock: 0, toBlock: 29, profile: null })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(3)
  })

  test("single block and exact boundary", () => {
    const single = planGetLogs({ fromBlock: 42, toBlock: 42, profile: alchemy })
    expect(single).toEqual({ ok: true, chunks: [{ fromBlock: 42, toBlock: 42 }] })
    const exact = planGetLogs({ fromBlock: 0, toBlock: 9, profile: alchemy })
    expect(exact).toEqual({ ok: true, chunks: [{ fromBlock: 0, toBlock: 9 }] })
  })

  test("invalid range", () => {
    const plan = planGetLogs({ fromBlock: 10, toBlock: 9, profile: alchemy })
    expect(plan.ok).toBe(false)
    if (plan.ok) return
    expect(plan.reason).toBe("invalid_range")
  })

  test("call budget exceeded is reported with the needed count", () => {
    const plan = planGetLogs({ fromBlock: 0, toBlock: 999, profile: alchemy, maxCalls: 3 })
    expect(plan.ok).toBe(false)
    if (plan.ok) return
    expect(plan.reason).toBe("call_budget_exceeded")
    expect(plan.callsNeeded).toBe(100)
    expect(plan.maxCalls).toBe(3)
  })
})
