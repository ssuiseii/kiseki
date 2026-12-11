import { describe, expect, test } from "vitest"
import { LATENCY_BACKOFF_MS, LatencyTracker, SLOW_LATENCY_MULTIPLE } from "../src/index.js"

const key = (provider: string, chain = "ethereum") => ({
  chain,
  provider,
  method: "eth_getLogs",
})

describe("LatencyTracker.normalizedMs", () => {
  test("milliseconds per log when the chunk returned logs", () => {
    expect(LatencyTracker.normalizedMs(500, 10, 10)).toBe(50)
    expect(LatencyTracker.normalizedMs(100, 100, 10)).toBe(1)
  })

  test("milliseconds per block when the chunk returned no logs", () => {
    expect(LatencyTracker.normalizedMs(500, 0, 10)).toBe(50)
    expect(LatencyTracker.normalizedMs(0, 0, 10)).toBe(0)
  })

  test("an empty range never divides by zero", () => {
    expect(LatencyTracker.normalizedMs(100, 0, 0)).toBe(100)
  })
})

describe("LatencyTracker scoring", () => {
  test("an unknown provider has no score", () => {
    const tracker = new LatencyTracker()
    expect(tracker.score(key("new"))).toBeUndefined()
    expect(tracker.bestScore("ethereum", "eth_getLogs")).toBeUndefined()
    expect(tracker.isCoolingDown(key("new"), 0)).toBe(false)
    expect(tracker.isProbeDue(key("new"))).toBe(false)
  })

  test("the first record sets the ewma, later records move it by 0.25", () => {
    const tracker = new LatencyTracker()
    tracker.record(key("a"), 100, 100, 10, 0)
    expect(tracker.score(key("a"))).toBe(1)
    tracker.record(key("a"), 200, 100, 10, 0)
    expect(tracker.score(key("a"))).toBeCloseTo(1.25, 10)
  })

  test("invalid durations are ignored", () => {
    const tracker = new LatencyTracker()
    tracker.record(key("a"), Number.NaN, 10, 10, 0)
    tracker.record(key("a"), -5, 10, 10, 0)
    expect(tracker.score(key("a"))).toBeUndefined()
  })

  test("bestScore is the lowest ewma for the chain and method", () => {
    const tracker = new LatencyTracker()
    tracker.record(key("a"), 100, 100, 10, 0)
    tracker.record(key("b"), 500, 10, 10, 0)
    expect(tracker.bestScore("ethereum", "eth_getLogs")).toBe(1)
    expect(tracker.bestScore("ethereum", "eth_getLogs", "a")).toBe(50)
    expect(tracker.bestScore("base", "eth_getLogs")).toBeUndefined()
    expect(tracker.bestScore("ethereum", "eth_call")).toBeUndefined()
  })

  test("a sole provider never cools down, however slow its chunks are", () => {
    // The best for the chain and method is the provider itself, so its
    // ewma can never exceed twice the best — it has nothing to be
    // slow compared against.
    const tracker = new LatencyTracker()
    tracker.record(key("only"), 5000, 10, 10, 0)
    expect(tracker.score(key("only"))).toBe(500)
    expect(tracker.isCoolingDown(key("only"), 0)).toBe(false)
    tracker.record(key("only"), 5000, 10, 10, 5000)
    tracker.record(key("only"), 5000, 10, 10, 10_000)
    expect(tracker.isCoolingDown(key("only"), 10_000)).toBe(false)
    expect(tracker.isProbeDue(key("only"))).toBe(false)
  })

  test("a fast chunk never cools a provider down, even beside a faster one", () => {
    const tracker = new LatencyTracker()
    tracker.record(key("fast"), 100, 100, 10, 0)
    tracker.record(key("ok"), 200, 100, 10, 0)
    // Second chunk: the slow check runs now, and 2 ms/log is not more
    // than twice the best of 1 ms/log.
    tracker.record(key("ok"), 200, 100, 10, 0)
    expect(tracker.score(key("ok"))).toBe(2)
    expect(tracker.isCoolingDown(key("ok"), 0)).toBe(false)
  })

  test("a slow chunk under 1,000 ms never cools a provider down", () => {
    // Slow is only judged on chunks that actually took time: a 100 ms
    // chunk at 100 ms/log is slow per log but too short to prove it.
    const tracker = new LatencyTracker()
    tracker.record(key("fast"), 100, 100, 10, 0)
    tracker.record(key("slow"), 100, 100, 10, 0)
    tracker.record(key("slow"), 1000, 10, 10, 0)
    expect(tracker.score(key("slow"))).toBeCloseTo(25.75, 10)
    expect(tracker.isCoolingDown(key("slow"), 0)).toBe(false)
  })
})

describe("LatencyTracker backoff and probes", () => {
  /**
   * A fast reference (1 ms/log) plus a slow provider. The slow provider
   * needs two records: the first one only sets its ewma, the second one
   * is where the slow check runs and the cooldown starts.
   */
  const withSlow = (): LatencyTracker => {
    const tracker = new LatencyTracker()
    tracker.record(key("fast"), 100, 100, 10, 0)
    tracker.record(key("slow"), 100, 100, 10, 0)
    tracker.record(key("slow"), 5000, 10, 10, 0)
    return tracker
  }

  test("the slow multiple is 2", () => {
    expect(SLOW_LATENCY_MULTIPLE).toBe(2)
  })

  test("backoff steps are 1, 2, 5, then 10 minutes", () => {
    expect([...LATENCY_BACKOFF_MS]).toEqual([60_000, 120_000, 300_000, 600_000])
  })

  test("a slow chunk cools down for 60 seconds, then a probe is due", () => {
    const tracker = withSlow()
    expect(tracker.isCoolingDown(key("slow"), 0)).toBe(true)
    expect(tracker.isCoolingDown(key("slow"), 59_999)).toBe(true)
    // Expiry flips the provider to probe-due instead of restoring it.
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
    expect(tracker.isProbeDue(key("slow"))).toBe(true)
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
  })

  test("bestScore skips a cooling-down provider", () => {
    const tracker = withSlow()
    expect(tracker.bestScore("ethereum", "eth_getLogs")).toBe(1)
    expect(tracker.bestScore("ethereum", "eth_getLogs", "fast")).toBeUndefined()
  })

  test("a fast probe restores gradually: one backoff step down, probe cleared", () => {
    const tracker = withSlow()
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), true, 60_000)
    expect(tracker.isProbeDue(key("slow"))).toBe(false)
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
    // One step down from step 1 lands back at the start: the next slow
    // chunk cools down for 60 seconds again, not 120.
    tracker.record(key("slow"), 5000, 10, 10, 60_000)
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(true)
    expect(tracker.isCoolingDown(key("slow"), 120_000)).toBe(false)
  })

  test("a slow probe extends the cooldown to the next backoff step", () => {
    const tracker = withSlow()
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), false, 60_000)
    expect(tracker.isProbeDue(key("slow"))).toBe(false)
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(true)
    expect(tracker.isCoolingDown(key("slow"), 179_999)).toBe(true)
    expect(tracker.isCoolingDown(key("slow"), 180_000)).toBe(false)
    expect(tracker.isProbeDue(key("slow"))).toBe(true)
  })

  test("repeated slow probes climb 60s, 120s, 300s, 600s, then stay at 600s", () => {
    const tracker = withSlow()
    // First cooldown ends at 60,000.
    expect(tracker.isCoolingDown(key("slow"), 60_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), false, 60_000)
    // Second cooldown ends at 60,000 + 120,000.
    expect(tracker.isCoolingDown(key("slow"), 180_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), false, 180_000)
    // Third cooldown ends at 180,000 + 300,000.
    expect(tracker.isCoolingDown(key("slow"), 480_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), false, 480_000)
    // Fourth cooldown ends at 480,000 + 600,000.
    expect(tracker.isCoolingDown(key("slow"), 1_080_000)).toBe(false)
    tracker.noteProbeResult(key("slow"), false, 1_080_000)
    // The step index caps: a fifth slow probe still cools 600 seconds.
    expect(tracker.isCoolingDown(key("slow"), 1_680_000)).toBe(false)
    expect(tracker.isProbeDue(key("slow"))).toBe(true)
  })

  test("a probe chunk never triggers a cooldown directly", () => {
    // Probe outcomes are judged by the caller through noteProbeResult;
    // recording the probe chunk itself must not cool the provider down.
    const tracker = new LatencyTracker()
    tracker.record(key("fast"), 100, 100, 10, 0)
    tracker.record(key("slow"), 100, 100, 10, 0)
    tracker.record(key("slow"), 5000, 10, 10, 0, { probe: true })
    expect(tracker.isCoolingDown(key("slow"), 0)).toBe(false)
    expect(tracker.score(key("slow"))).toBeCloseTo(125.75, 10)
  })

  test("noteProbeResult on an unknown provider is a no-op", () => {
    const tracker = new LatencyTracker()
    expect(() => tracker.noteProbeResult(key("ghost"), true, 0)).not.toThrow()
    expect(tracker.isProbeDue(key("ghost"))).toBe(false)
  })
})
