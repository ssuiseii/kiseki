/**
 * dRPC conformance: defaults, costs, capability/limit matchers, and a
 * smoke call through a real pool adapter. Error fixtures are copied
 * verbatim from the live measurement (notes/research-notes/drpc-provider.md,
 * 2026-12-09, 182 probes, one free-tier account).
 */

import { describe, expect, test } from "vitest"
import {
  createPoolAdapter,
  lookupCost,
  type CoreDeps,
  type JsonRpcError,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"
import { DRPC_CU } from "../src/costs.js"
import { defaults } from "../src/defaults.js"
import { matchDrpcCapability } from "../src/errors.js"
import { drpcLimits, matchDrpcLimitError } from "../src/limits.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

const adapterFor = (chain: "ethereum" | "bsc" | "optimism", deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: `drpc-${chain}`,
    provider: instance.provider,
    package: "@kiseki/drpc",
    url_template: instance.url_template,
    apikeys: [{ token: "test-key", label: "a", buckets: instance.buckets }],
    methods: instance.methods,
    ...(instance.excludedMethods === undefined
      ? {}
      : { excludedMethods: instance.excludedMethods }),
    logsDepth: instance.logsDepth,
    stateDepth: instance.stateDepth,
  }
  return createPoolAdapter(cfg, deps, {
    costs: DRPC_CU,
    matchCapability: matchDrpcCapability,
    limits: drpcLimits({ logsDepth: instance.logsDepth, stateDepth: instance.stateDepth }),
  })
}

/** A fetch that captures the request URL and answers with `body`. */
const capturingFetch = (body: unknown, seen: { url?: string }): typeof fetch =>
  (async (input: unknown) => {
    seen.url = String(input)
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

describe("dRPC defaults", () => {
  test("serves ethereum, optimism and bsc on the load-balanced host", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual(["bsc", "ethereum", "optimism"])
    for (const chain of ["ethereum", "optimism", "bsc"] as const) {
      const instance = defaults.chains[chain]![0]!
      expect(instance.url_template).toBe(`https://lb.drpc.live/${chain}/{apikey}`)
      expect(instance.methods).toEqual(["eth_*", "trace_*", "debug_traceTransaction"])
    }
  })

  test("archive depths: full for ethereum/optimism, 10k conservative for bsc", () => {
    expect(defaults.chains["ethereum"]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["ethereum"]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["optimism"]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["optimism"]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["bsc"]![0]!.logsDepth).toBe(10_000)
    expect(defaults.chains["bsc"]![0]!.stateDepth).toBe(10_000)
  })

  test("filter and txpool methods are excluded (free plan gates them, code 35)", () => {
    for (const chain of ["ethereum", "optimism", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.excludedMethods).toEqual([
        "eth_newFilter",
        "eth_getFilterChanges",
        "eth_getFilterLogs",
        "eth_newBlockFilter",
        "eth_newPendingTransactionFilter",
        "txpool_*",
      ])
    }
  })

  test("bucket is 500 CU/s from the docs (25 RPS at 20 CU per call)", () => {
    for (const chain of ["ethereum", "optimism", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.buckets).toEqual([
        { capacity: 500, refill_per_second: 500 },
      ])
    }
  })
})

describe("dRPC costs", () => {
  test("flat 20 CU per priced method, 0 for eth_chainId", () => {
    expect(lookupCost(DRPC_CU, "eth_getBalance")).toBe(20)
    expect(lookupCost(DRPC_CU, "eth_getLogs")).toBe(20)
    expect(lookupCost(DRPC_CU, "trace_block")).toBe(20)
    expect(lookupCost(DRPC_CU, "debug_traceTransaction")).toBe(20)
    expect(lookupCost(DRPC_CU, "eth_chainId")).toBe(0)
  })
})

describe("dRPC capability matcher", () => {
  test("code 35 free-plan method gate is a method mismatch", () => {
    expect(
      matchDrpcCapability(
        error(35, "method is not available on free plan, please upgrade to paid plan"),
        false,
      ),
    ).toBe("method")
    expect(matchDrpcCapability(error(35, "method is not available on free plan"), false)).toBe(
      "method",
    )
  })

  test("code 35 range message is NOT a capability mismatch", () => {
    // Same code, different meaning: the limit matcher owns this one.
    expect(
      matchDrpcCapability(error(35, "ranges over 100 blocks are not supported on free plan"), false),
    ).toBeNull()
  })

  test("-32601 with a method-not-found message is a method mismatch", () => {
    expect(matchDrpcCapability(error(-32601, "Method not found"), false)).toBe("method")
  })

  test("-32601 for a bad address param regroups without poisoning the method", () => {
    // Measured (round 1, Optimism typo): dRPC uses -32601 for a plain
    // param error. Returning "params" keeps the generic table from
    // recording a runtime note that the method is unsupported.
    expect(
      matchDrpcCapability(
        error(
          -32601,
          "json: cannot unmarshal hex string of odd length into Go value of type common.Address",
        ),
        false,
      ),
    ).toBe("params")
  })

  test("limit and archive errors stay null (final domain errors)", () => {
    expect(
      matchDrpcCapability(
        error(-32602, "query exceeds max results 20000, retry with the range 26591854-26591865"),
        false,
      ),
    ).toBeNull()
    expect(matchDrpcCapability(error(27, "Unknown state. First available state is 1"), true)).toBeNull()
    expect(
      matchDrpcCapability(
        error(
          -32005,
          "You have reached the maximum API usage limit of public. If you need higher throughput, please check out https://meganode.nodereal.io/",
        ),
        true,
      ),
    ).toBeNull()
    expect(
      matchDrpcCapability(
        error(5, "Error: -32602, Tracer object with 'tracer' param is required for debug_traceTransaction"),
        false,
      ),
    ).toBeNull()
  })
})

describe("dRPC limit profile", () => {
  test("eth_getLogs: 101 blocks, 20,000 results, depths follow the chain", () => {
    const full = drpcLimits({
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })[0]!
    expect(full.method).toBe("eth_getLogs")
    expect(full.maxBlockRange).toBe(101)
    expect(full.maxResults).toBe(20000)
    expect(full.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(drpcLimits({ logsDepth: 10_000, stateDepth: 10_000 })[0]!.logsDepth).toBe(10_000)
  })

  test("range-too-wide is a block_range limit", () => {
    expect(
      matchDrpcLimitError(error(35, "ranges over 100 blocks are not supported on free plan")),
    ).toBe("block_range")
  })

  test("max-results is a result_count limit", () => {
    expect(
      matchDrpcLimitError(
        error(-32602, "query exceeds max results 20000, retry with the range 26591854-26591865"),
      ),
    ).toBe("result_count")
  })

  test("BSC old-range message is not a splittable limit", () => {
    // Age, not width: splitting a too-old range only produces smaller
    // too-old ranges.
    expect(
      matchDrpcLimitError(
        error(-32602, "only the latest 250 blocks are served: fromBlock must be >= 138318881"),
      ),
    ).toBeNull()
    expect(
      matchDrpcLimitError(error(35, "method is not available on free plan")),
    ).toBeNull()
  })
})

describe("dRPC smoke through a real adapter", () => {
  test("eth_blockNumber posts to the per-chain host with the key in the path", async () => {
    const seen: { url?: string } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }, seen),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(seen.url).toBe("https://lb.drpc.live/ethereum/test-key")
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries[0]?.ok).toBe(true)
      if (outcome.entries[0]?.ok) expect(outcome.entries[0].result).toBe("0x1955a59")
    }
  })

  test("the verbatim max-results error is a final domain error", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32602,
            message: "query exceeds max results 20000, retry with the range 26591854-26591865",
          },
        },
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_getLogs", [
      { fromBlock: "0x1955a38", toBlock: "0x1955a57" },
    ])
    // A final domain error for every item is its own outcome kind
    // (outcome.ts): the router takes it as the answer, it does not regroup.
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) {
        expect(entry.error.code).toBe(-32602)
        expect(entry.final).toBe(true)
      }
    }
  })

  test("BSC adapter answers eth_blockNumber on the BSC host", async () => {
    const seen: { url?: string } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x83c0a13" }, seen),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(seen.url).toBe("https://lb.drpc.live/bsc/test-key")
    expect(outcome.kind).toBe("success")
  })
})
