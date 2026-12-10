import { describe, expect, test } from "vitest"
import { planGetLogs, type MethodLimitProfile } from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"

const alchemy = ALCHEMY_LIMITS[0]!
const ankr = ankrLimits(false)[0]!

/** A drpc-style profile: the engine must support it with no code change. */
const drpc: MethodLimitProfile = {
  method: "eth_getLogs",
  maxBlockRange: 1000,
  maxResults: 5000,
  archive: true,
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

  test("Ankr dense with an estimate: result cap binds through density", () => {
    // 9,638 logs in 10 blocks ≈ 964 logs/block → floor(10000 / 964) = 10.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 99,
      profile: ankr,
      estimatedLogsPerBlock: 964,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(10)
  })

  test("Ankr filtered with a low estimate: density chunk capped at 10 blocks", () => {
    // Without the fixed cap the density math would allow a 1,000-block
    // chunk (10,000 results / 1 log per block); the locked 10-block cap
    // (8 Dec 2026) wins, so 1,000 blocks become 100 chunks of 10.
    const plan = planGetLogs({
      fromBlock: 0,
      toBlock: 999,
      profile: ankr,
      estimatedLogsPerBlock: 1,
      maxCalls: 100,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(100)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 9 })
    expect(plan.chunks[99]).toEqual({ fromBlock: 990, toBlock: 999 })
  })

  test("drpc profile: no engine change, but chunks are capped at 10 blocks", () => {
    // Declaring the profile is still enough — no engine code change —
    // but a 1,000-block profile no longer yields 1,000-block chunks:
    // the locked 10-block cap (8 Dec 2026) applies to every provider.
    const plan = planGetLogs({ fromBlock: 0, toBlock: 99, profile: drpc })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.chunks).toHaveLength(10)
    expect(plan.chunks[0]).toEqual({ fromBlock: 0, toBlock: 9 })
    expect(plan.chunks[9]).toEqual({ fromBlock: 90, toBlock: 99 })
    const big = planGetLogs({ fromBlock: 0, toBlock: 2499, profile: drpc, maxCalls: 300 })
    expect(big.ok).toBe(true)
    if (!big.ok) return
    expect(big.chunks).toHaveLength(250)
    expect(big.chunks[0]).toEqual({ fromBlock: 0, toBlock: 9 })
    expect(big.chunks[249]).toEqual({ fromBlock: 2490, toBlock: 2499 })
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
