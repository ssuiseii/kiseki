/**
 * Generic provider: config mapping — depth mapping, limit profile,
 * bucket defaults/overrides, and `{chain}` substitution in
 * `url_template`. No live calls: every adapter call goes through a
 * capturing fake fetch.
 */

import { describe, expect, test } from "vitest"
import { createPoolAdapter } from "@kiseki/engine"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"
import { GENERIC_COSTS } from "../src/costs.js"
import { matchGenericCapability } from "../src/errors.js"
import { Config, genericInstanceConfig, toDepth } from "../src/index.js"
import { genericLimits } from "../src/limits.js"

/** A fetch that captures the request URL and answers with `body`. */
const capturingFetch = (body: unknown, seen: { url?: string }): typeof fetch =>
  (async (input: unknown) => {
    seen.url = String(input)
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

const minimal = {
  apikeys: ["key-1", "key-2"],
  chains: ["ethereum"],
  url_template: "https://example.invalid/{chain}/{apikey}",
  methods: ["eth_*"],
} as const

describe("toDepth", () => {
  test('"full" is genesis, a number is a sliding window, null/absent stays unknown', () => {
    expect(toDepth("full")).toBe(Number.POSITIVE_INFINITY)
    expect(toDepth(500)).toBe(500)
    expect(toDepth(0)).toBe(0)
    expect(toDepth(null)).toBeNull()
    expect(toDepth(undefined)).toBeNull()
  })
})

describe("Config", () => {
  test("minimal config parses: limits, buckets and depths all absent", () => {
    const parsed = Config.parse(minimal)
    expect(parsed.max_block_range).toBeUndefined()
    expect(parsed.max_results).toBeUndefined()
    expect(parsed.buckets).toBeUndefined()
    expect(parsed.logs_depth).toBeUndefined()
    expect(parsed.state_depth).toBeUndefined()
  })

  test("full config parses: limits, buckets and depths preserved", () => {
    const parsed = Config.parse({
      ...minimal,
      logs_depth: "full",
      state_depth: 1000,
      max_block_range: 101,
      max_results: 20000,
      buckets: [{ capacity: 50, refill_per_second: 5 }],
      timeout_ms: 5000,
    })
    expect(parsed.logs_depth).toBe("full")
    expect(parsed.state_depth).toBe(1000)
    expect(parsed.max_block_range).toBe(101)
    expect(parsed.max_results).toBe(20000)
    expect(parsed.buckets).toEqual([{ capacity: 50, refill_per_second: 5 }])
    expect(parsed.timeout_ms).toBe(5000)
  })

  test("invalid limits and buckets are rejected", () => {
    expect(() => Config.parse({ ...minimal, max_block_range: 0 })).toThrow()
    expect(() => Config.parse({ ...minimal, max_results: -1 })).toThrow()
    expect(() => Config.parse({ ...minimal, buckets: [] })).toThrow()
    expect(() =>
      Config.parse({ ...minimal, buckets: [{ capacity: 0, refill_per_second: 10 }] }),
    ).toThrow()
    expect(() =>
      Config.parse({ ...minimal, buckets: [{ capacity: 10, refill_per_second: 0 }] }),
    ).toThrow()
  })
})

describe("genericLimits", () => {
  test("no declared limit means no profile (planner fallback, not an invented number)", () => {
    expect(
      genericLimits({ maxBlockRange: null, maxResults: null, logsDepth: null, stateDepth: null }),
    ).toEqual([])
  })

  test("one declared limit is enough for a profile; the other stays null", () => {
    expect(
      genericLimits({
        maxBlockRange: 101,
        maxResults: null,
        logsDepth: Number.POSITIVE_INFINITY,
        stateDepth: null,
      }),
    ).toEqual([
      {
        method: "eth_getLogs",
        maxBlockRange: 101,
        maxResults: null,
        logsDepth: Number.POSITIVE_INFINITY,
        stateDepth: null,
      },
    ])
    expect(
      genericLimits({ maxBlockRange: null, maxResults: 20000, logsDepth: null, stateDepth: 1000 }),
    ).toEqual([
      {
        method: "eth_getLogs",
        maxBlockRange: null,
        maxResults: 20000,
        logsDepth: null,
        stateDepth: 1000,
      },
    ])
  })
})

describe("genericInstanceConfig", () => {
  test("substitutes {chain} per chain and leaves {apikey} for the pool", () => {
    const config = Config.parse(minimal)
    expect(genericInstanceConfig(config, "ethereum").url_template).toBe(
      "https://example.invalid/ethereum/{apikey}",
    )
    expect(genericInstanceConfig(config, "zksync").url_template).toBe(
      "https://example.invalid/zksync/{apikey}",
    )
  })

  test("a template without {chain} is shared unchanged across chains", () => {
    const config = Config.parse({ ...minimal, url_template: "https://example.invalid/{apikey}" })
    expect(genericInstanceConfig(config, "ethereum").url_template).toBe(
      "https://example.invalid/{apikey}",
    )
    expect(genericInstanceConfig(config, "zksync").url_template).toBe(
      "https://example.invalid/{apikey}",
    )
  })

  test("buckets default to one 100/10 bucket on every key", () => {
    const cfg = genericInstanceConfig(Config.parse(minimal), "ethereum")
    expect(cfg.name).toBe("generic-ethereum")
    expect(cfg.apikeys).toEqual([
      { token: "key-1", label: "generic-a", buckets: [{ capacity: 100, refill_per_second: 10 }] },
      { token: "key-2", label: "generic-b", buckets: [{ capacity: 100, refill_per_second: 10 }] },
    ])
  })

  test("configured buckets replace the default on every key", () => {
    const cfg = genericInstanceConfig(
      Config.parse({ ...minimal, buckets: [{ capacity: 50, refill_per_second: 5 }] }),
      "ethereum",
    )
    expect(cfg.apikeys[0]!.buckets).toEqual([{ capacity: 50, refill_per_second: 5 }])
    expect(cfg.apikeys[1]!.buckets).toEqual([{ capacity: 50, refill_per_second: 5 }])
  })

  test("depths map through toDepth: full is genesis, null/absent stays unknown", () => {
    const cfg = genericInstanceConfig(
      Config.parse({ ...minimal, logs_depth: "full", state_depth: null }),
      "ethereum",
    )
    expect(cfg.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(cfg.stateDepth).toBeNull()
    const absent = genericInstanceConfig(Config.parse(minimal), "ethereum")
    expect(absent.logsDepth).toBeNull()
    expect(absent.stateDepth).toBeNull()
  })

  test("optional fields pass through only when set", () => {
    const cfg = genericInstanceConfig(
      Config.parse({ ...minimal, excluded_methods: ["eth_coinbase"], timeout_ms: 5000 }),
      "ethereum",
    )
    expect(cfg.excludedMethods).toEqual(["eth_coinbase"])
    expect(cfg.timeout_ms).toBe(5000)
    const bare = genericInstanceConfig(Config.parse(minimal), "ethereum")
    expect("excludedMethods" in bare).toBe(false)
    expect("timeout_ms" in bare).toBe(false)
  })
})

describe("generic adapter smoke", () => {
  test("{chain} and {apikey} both land in the request URL", async () => {
    // One key, so the URL is deterministic: key choice is random.
    const config = Config.parse({ ...minimal, apikeys: ["key-1"] })
    const cfg = genericInstanceConfig(config, "ethereum")
    const limits = genericLimits({
      maxBlockRange: config.max_block_range ?? null,
      maxResults: config.max_results ?? null,
      logsDepth: toDepth(config.logs_depth),
      stateDepth: toDepth(config.state_depth),
    })
    const seen: { url?: string } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x1" }, seen),
    )
    const adapter = createPoolAdapter(cfg, deps, {
      costs: GENERIC_COSTS,
      matchCapability: matchGenericCapability,
      limits,
    })
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("success")
    expect(seen.url).toBe("https://example.invalid/ethereum/key-1")
    if (outcome.kind === "success") {
      expect(outcome.entries[0]?.ok).toBe(true)
      if (outcome.entries[0]?.ok) expect(outcome.entries[0].result).toBe("0x1")
    }
  })
})
