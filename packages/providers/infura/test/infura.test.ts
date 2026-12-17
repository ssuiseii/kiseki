/**
 * Infura conformance: defaults, costs, capability/limit/rate
 * matchers, config shape, per-network bucket identity, and smoke
 * calls through real pool adapters. Error strings are copied from
 * the live measurement (2026-12-17, one free-tier account).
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
import { Context } from "cordis"
import { KisekiEngine } from "@kiseki/engine"
import { INFURA_COSTS } from "../src/costs.js"
import { defaults, INFURA_CHAINS, INFURA_EXCLUDED_METHODS } from "../src/defaults.js"
import { matchInfuraCapability, matchInfuraRateLimit } from "../src/errors.js"
import { Config, InfuraProvider, infuraInstanceName, infuraKeyLabel } from "../src/index.js"
import { infuraLimits, matchInfuraLimitError } from "../src/limits.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

const adapterFor = (chain: (typeof INFURA_CHAINS)[number], deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: infuraInstanceName(undefined, chain),
    provider: instance.provider,
    package: "@kiseki/infura",
    url_template: instance.url_template,
    apikeys: [
      {
        token: "test-key",
        label: infuraKeyLabel(undefined, chain, 0),
        buckets: instance.buckets,
      },
    ],
    methods: instance.methods,
    ...(instance.excludedMethods === undefined
      ? {}
      : { excludedMethods: instance.excludedMethods }),
    logsDepth: instance.logsDepth,
    stateDepth: instance.stateDepth,
  }
  return createPoolAdapter(cfg, deps, {
    costs: INFURA_COSTS,
    matchCapability: matchInfuraCapability,
    matchRateLimit: matchInfuraRateLimit,
    limits: infuraLimits(chain),
  })
}

/** A fetch that captures URL + body and answers with `body`. */
const capturingFetch = (
  body: unknown,
  seen: { url?: string; body?: unknown },
  status = 200,
): typeof fetch =>
  (async (input: unknown, init?: { body?: unknown }) => {
    seen.url = String(input)
    seen.body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch

const batchAttempt = (
  adapter: ReturnType<typeof adapterFor>,
  chain: string,
  items: { originalIndex: number; id: number; method: string; params: unknown[]; historical: boolean }[],
) =>
  adapter.attempt(
    {
      chain,
      items,
      needsArchive: false,
      idempotency: "READ",
      timeoutMs: 10_000,
    },
    { attempt: 0, logger: { debug() {}, info() {}, warn() {}, error() {} }, now: () => 0 },
  )

describe("Infura defaults", () => {
  test("serves five chains on their network hosts, key in the URL path", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual([
      "arbitrum",
      "bsc",
      "ethereum",
      "optimism",
      "polygon",
    ])
    expect(defaults.chains["ethereum"]![0]!.url_template).toBe(
      "https://mainnet.infura.io/v3/{apikey}",
    )
    expect(defaults.chains["bsc"]![0]!.url_template).toBe(
      "https://bsc-mainnet.infura.io/v3/{apikey}",
    )
    expect(defaults.chains["arbitrum"]![0]!.url_template).toBe(
      "https://arbitrum-mainnet.infura.io/v3/{apikey}",
    )
    expect(defaults.chains["optimism"]![0]!.url_template).toBe(
      "https://optimism-mainnet.infura.io/v3/{apikey}",
    )
    expect(defaults.chains["polygon"]![0]!.url_template).toBe(
      "https://polygon-mainnet.infura.io/v3/{apikey}",
    )
  })

  test("each chain carries its own provider identity for per-network metering", () => {
    for (const chain of INFURA_CHAINS) {
      expect(defaults.chains[chain]![0]!.provider).toBe(`infura-${chain}`)
    }
  })

  test("claims eth_*/net_*/web3_* with full archive depths and the credit bucket", () => {
    for (const chain of INFURA_CHAINS) {
      const instance = defaults.chains[chain]![0]!
      expect(instance.methods).toEqual(["eth_*", "net_*", "web3_*"])
      expect(instance.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(instance.stateDepth).toBe(Number.POSITIVE_INFINITY)
      expect(instance.buckets).toEqual([{ capacity: 2000, refill_per_second: 500 }])
      for (const excluded of INFURA_EXCLUDED_METHODS) {
        expect(instance.excludedMethods).toContain(excluded)
      }
    }
  })

  test("per-chain deny lists match the measured method matrix", () => {
    const excluded = (chain: (typeof INFURA_CHAINS)[number]) =>
      defaults.chains[chain]![0]!.excludedMethods!
    expect(excluded("ethereum")).toContain("eth_mining")
    expect(excluded("ethereum")).toContain("eth_hashrate")
    expect(excluded("ethereum")).toContain("eth_getRawTransactionByHash")
    expect(excluded("ethereum")).not.toContain("eth_blobBaseFee")
    expect(excluded("bsc")).toContain("eth_blobBaseFee")
    expect(excluded("bsc")).toContain("eth_protocolVersion")
    expect(excluded("bsc")).toContain("eth_hashrate")
    expect(excluded("bsc")).not.toContain("eth_mining")
    expect(excluded("bsc")).not.toContain("eth_getRawTransactionByHash")
    expect(excluded("arbitrum")).toContain("eth_mining")
    expect(excluded("arbitrum")).toContain("eth_getRawTransactionByHash")
    expect(excluded("optimism")).toContain("eth_mining")
    expect(excluded("optimism")).toContain("eth_getProof")
    expect(excluded("optimism")).not.toContain("eth_hashrate")
    expect(excluded("polygon")).toContain("eth_blobBaseFee")
    expect(excluded("polygon")).not.toContain("eth_mining")
    expect(excluded("polygon")).not.toContain("eth_getProof")
  })
})

describe("Infura costs", () => {
  test("prices methods in documented credits, exact entries beating the eth_* fallback", () => {
    expect(lookupCost(INFURA_COSTS, "eth_blockNumber")).toBe(80)
    expect(lookupCost(INFURA_COSTS, "eth_call")).toBe(80)
    expect(lookupCost(INFURA_COSTS, "eth_chainId")).toBe(5)
    expect(lookupCost(INFURA_COSTS, "net_version")).toBe(5)
    expect(lookupCost(INFURA_COSTS, "eth_getLogs")).toBe(255)
    expect(lookupCost(INFURA_COSTS, "eth_getFilterLogs")).toBe(255)
    expect(lookupCost(INFURA_COSTS, "eth_getFilterChanges")).toBe(140)
    expect(lookupCost(INFURA_COSTS, "eth_getProof")).toBe(150)
    expect(lookupCost(INFURA_COSTS, "eth_getUncleCountByBlockHash")).toBe(150)
    expect(lookupCost(INFURA_COSTS, "eth_estimateGas")).toBe(300)
    expect(lookupCost(INFURA_COSTS, "eth_getBlockReceipts")).toBe(1000)
  })

  test("every priced method is affordable inside the 2,000-credit bucket", () => {
    for (const cost of Object.values(INFURA_COSTS)) {
      expect(cost).toBeLessThanOrEqual(2000)
    }
  })
})

describe("Infura config shape", () => {
  test("accepts a key list with an account, and without one", () => {
    const parsed = Config.parse({
      account: "team-a",
      apikeys: ["k-1", "k-2"],
      chains: ["ethereum", "bsc"],
    })
    expect(parsed.account).toBe("team-a")
    expect(parsed.apikeys).toEqual(["k-1", "k-2"])
    expect(Config.parse({ apikeys: ["k"], chains: ["bsc"] }).account).toBeUndefined()
  })

  test("rejects an empty key list, an empty chain list, and a non-slug account", () => {
    expect(() => Config.parse({ apikeys: [], chains: ["bsc"] })).toThrow()
    expect(() => Config.parse({ apikeys: ["k"], chains: [] })).toThrow()
    expect(() =>
      Config.parse({ account: "team a", apikeys: ["k"], chains: ["bsc"] }),
    ).toThrow()
  })

  test("instance names carry the account; key labels carry account and chain", () => {
    expect(infuraInstanceName(undefined, "bsc")).toBe("infura-bsc")
    expect(infuraInstanceName("team-a", "bsc")).toBe("infura-team-a-bsc")
    expect(infuraKeyLabel(undefined, "bsc", 0)).toBe("infura-default-bsc-a")
    expect(infuraKeyLabel("team-a", "ethereum", 1)).toBe("infura-team-a-ethereum-b")
  })
})

describe("Infura per-network buckets", () => {
  test("apply meters each chain of one token on its own bucket array", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = InfuraProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["infura-a-1"],
      chains: ["ethereum", "bsc"],
    })
    const eth = engine.buckets.peek("infura-ethereum", "infura-a-1")
    const bsc = engine.buckets.peek("infura-bsc", "infura-a-1")
    expect(eth).toBeDefined()
    expect(bsc).toBeDefined()
    // Same token, different networks: separate 2,000-credit budgets.
    expect(eth!.buckets).not.toBe(bsc!.buckets)
    expect(eth!.credits(Date.now())).toEqual([2000])
    expect(bsc!.credits(Date.now())).toEqual([2000])
    dispose()
  })

  test("apply registers one adapter per chain; dispose unregisters them", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = InfuraProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["infura-a-1"],
      chains: ["ethereum", "bsc", "optimism"],
    })
    for (const chain of ["ethereum", "bsc", "optimism"] as const) {
      const name = `infura-team-a-${chain}`
      expect(engine.adapter(name)).toBeDefined()
      const registered = engine.registry.get(name)
      expect(registered?.provider).toBe(`infura-${chain}`)
      expect(registered?.chains).toEqual([chain])
      expect(registered?.apikeys[0]?.label).toBe(`infura-team-a-${chain}-a`)
    }
    dispose()
    expect(engine.adapter("infura-team-a-bsc")).toBeUndefined()
    expect(engine.registry.get("infura-team-a-bsc")).toBeUndefined()
  })

  test("apply fails on an unserved chain", () => {
    const ctx = new Context()
    new KisekiEngine(ctx)
    expect(() =>
      InfuraProvider.apply(ctx, { apikeys: ["k"], chains: ["base"] }),
    ).toThrow(/chain not served in defaults: base/)
  })
})

describe("Infura capability matcher", () => {
  test("claims the method-not-available message as method, case-insensitively", () => {
    expect(
      matchInfuraCapability(
        error(-32601, "The method trace_transaction does not exist/is not available"),
        false,
      ),
    ).toBe("method")
    expect(
      matchInfuraCapability(
        error(-32601, "the method eth_mining does not exist/is not available"),
        false,
      ),
    ).toBe("method")
    expect(matchInfuraCapability(error(-32601, "Method not found"), false)).toBe("params")
  })

  test("claims batch-size, proof-window, and filter-cap shapes as params", () => {
    expect(
      matchInfuraCapability(
        error(-32005, "batch size exceeds the per method rate limit. batch size: 501 limit: 500"),
        false,
      ),
    ).toBe("params")
    expect(
      matchInfuraCapability(error(-32614, "eth_getProof is limited to a 10,000 range"), true),
    ).toBe("params")
    expect(
      matchInfuraCapability(
        error(-32000, "historical state 0xabc is not available"),
        true,
      ),
    ).toBe("params")
    expect(
      matchInfuraCapability(
        error(-32000, "missing trie node 0xabc (path ) state 0xdef is not available"),
        true,
      ),
    ).toBe("params")
    expect(
      matchInfuraCapability(
        error(-32602, "distance to target block exceeds maximum proof window"),
        true,
      ),
    ).toBe("params")
    expect(
      matchInfuraCapability(error(-32603, "no state found for block number 160962645"), false),
    ).toBe("params")
    expect(matchInfuraCapability(error(-32603, "header not found"), false)).toBe("params")
    expect(matchInfuraCapability(error(-32603, "unimplemented"), false)).toBe("method")
    expect(
      matchInfuraCapability(error(-32602, "pending logs are not supported"), false),
    ).toBe("params")
    expect(
      matchInfuraCapability(
        error(-32600, "This query contains 5001 filters. The current limit is 5000."),
        false,
      ),
    ).toBe("params")
  })

  test("leaves domain answers and caller bugs unclaimed", () => {
    expect(
      matchInfuraCapability(error(3, "execution reverted: ERC20: transfer amount exceeds allowance"), false),
    ).toBeNull()
    expect(matchInfuraCapability(error(-32000, "invalid opcode: INVALID"), false)).toBeNull()
    expect(
      matchInfuraCapability(error(-32602, "invalid argument 0: hex string has length 4, want 40 for common.Address"), false),
    ).toBeNull()
    expect(matchInfuraCapability(error(-32602, "invalid address: 0x1234"), false)).toBeNull()
    expect(matchInfuraCapability(error(-32001, "resource not found"), false)).toBeNull()
    expect(matchInfuraCapability(error(-32603, "Internal error"), false)).toBeNull()
    // Limit shapes belong to the limit matcher, not this one.
    expect(
      matchInfuraCapability(error(-32005, "query returned more than 10000 results. Try with this block range [0x1, 0x2]."), false),
    ).toBeNull()
  })
})

describe("Infura rate-limit matcher", () => {
  test("claims only the Too Many Requests shape", () => {
    expect(matchInfuraRateLimit(error(-32005, "Too Many Requests"))).toBe(true)
    expect(
      matchInfuraRateLimit(error(-32005, "query returned more than 10000 results")),
    ).toBe(false)
    expect(
      matchInfuraRateLimit(error(-32005, "batch size exceeds the per method rate limit")),
    ).toBe(false)
    expect(matchInfuraRateLimit(error(-32602, "Too Many Requests"))).toBe(false)
  })
})

describe("Infura limit profiles", () => {
  test("declares getLogs range/result caps per chain, BSC unknown-range", () => {
    for (const chain of INFURA_CHAINS) {
      const profiles = infuraLimits(chain)
      const getLogs = profiles.find((profile) => profile.method === "eth_getLogs")!
      expect(getLogs.maxResults).toBe(10000)
      expect(getLogs.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(getLogs.stateDepth).toBe(Number.POSITIVE_INFINITY)
      if (chain === "bsc") {
        expect(getLogs.maxBlockRange).toBeNull()
        expect(getLogs.unknownRangeLimit).toBe(true)
      } else {
        expect(getLogs.maxBlockRange).toBe(10001)
        expect(getLogs.unknownRangeLimit).toBeUndefined()
      }
    }
  })

  test("declares proof depths per chain and no proof profile on optimism", () => {
    const proofDepth = (chain: (typeof INFURA_CHAINS)[number]) =>
      infuraLimits(chain).find((profile) => profile.method === "eth_getProof")?.stateDepth
    expect(proofDepth("ethereum")).toBe(Number.POSITIVE_INFINITY)
    expect(proofDepth("bsc")).toBe(128)
    expect(proofDepth("arbitrum")).toBe(128)
    expect(proofDepth("polygon")).toBe(128)
    expect(proofDepth("optimism")).toBeUndefined()
  })

  test("throws on an unserved chain", () => {
    expect(() => infuraLimits("base")).toThrow(/no limit profile for chain base/)
  })
})

describe("Infura limit matcher", () => {
  test("claims the gateway range bound and the BSC node bound as block_range", () => {
    expect(matchInfuraLimitError(error(-32602, "range 10001 exceeds limit of 10000"))).toBe(
      "block_range",
    )
    expect(matchInfuraLimitError(error(-32602, "range 99999 exceeds limit of 10000"))).toBe(
      "block_range",
    )
    expect(matchInfuraLimitError(error(-32602, "exceed maximum block range 5000"))).toBe(
      "block_range",
    )
  })

  test("rejects the underflowed span of fromBlock above toBlock", () => {
    expect(
      matchInfuraLimitError(error(-32602, "range 18446744073709551611 exceeds limit of 10000")),
    ).toBeNull()
    expect(
      matchInfuraLimitError(error(-32602, "range 18446744073709551615 exceeds limit of 10000")),
    ).toBeNull()
  })

  test("claims the result cap and the documented timeout as result_count", () => {
    expect(
      matchInfuraLimitError(
        error(-32005, "query returned more than 10000 results. Try with this block range [0x196aa5e, 0x196aa6d]."),
      ),
    ).toBe("result_count")
    expect(matchInfuraLimitError(error(-32005, "query timeout exceeded"))).toBe("result_count")
  })

  test("leaves caller bugs and capability shapes unclaimed", () => {
    expect(matchInfuraLimitError(error(-32602, "invalid address: 0x1234"))).toBeNull()
    expect(matchInfuraLimitError(error(-32602, "pending logs are not supported"))).toBeNull()
    expect(matchInfuraLimitError(error(-32005, "Too Many Requests"))).toBeNull()
    expect(
      matchInfuraLimitError(error(-32600, "This query contains 5001 filters. The current limit is 5000.")),
    ).toBeNull()
  })
})

describe("Infura smoke through real adapters", () => {
  test("eth_blockNumber posts to the network host with the key in the path", async () => {
    const seen: { url?: string; body?: unknown } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x855c2c1" }, seen),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(seen.url).toBe("https://bsc-mainnet.infura.io/v3/test-key")
    expect(outcome.kind).toBe("success")
  })

  test("a bare rate-limit object in a batch regroups its item and keeps siblings", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        [
          { jsonrpc: "2.0", id: 1, result: "0x1" },
          { code: -32005, message: "Too Many Requests", data: { see: "https://infura.io/dashboard" } },
        ],
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await batchAttempt(adapter, "ethereum", [
      { originalIndex: 0, id: 1, method: "eth_chainId", params: [], historical: false },
      { originalIndex: 1, id: 2, method: "eth_blockNumber", params: [], historical: false },
    ])
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries).toHaveLength(1)
      expect(outcome.entries[0]?.ok).toBe(true)
      expect(outcome.unsupportedItems).toHaveLength(1)
      expect(outcome.unsupportedItems?.[0]?.originalIndex).toBe(1)
      expect(outcome.unsupportedItems?.[0]?.cap).toBe("params")
      expect(outcome.unsupportedItems?.[0]?.providerError.code).toBe(-32005)
    }
    // The key was parked: its bucket drained on the limit signal.
    const state = deps.bucketRegistry.peek("infura-ethereum", "test-key")
    expect(state).toBeDefined()
    expect(state!.credits(0)[0]).toBeLessThan(2000)
  })

  test("an oversized batch answered with placeholder id 0 regroups every item", async () => {
    const batchSizeError = {
      jsonrpc: "",
      id: 0,
      error: {
        code: -32005,
        message: "batch size exceeds the per method rate limit. batch size: 501 limit: 500",
      },
    }
    const deps = makeTestDeps(capturingFetch([batchSizeError, batchSizeError], {}))
    const adapter = adapterFor("ethereum", deps)
    const outcome = await batchAttempt(adapter, "ethereum", [
      { originalIndex: 0, id: 1, method: "eth_blockNumber", params: [], historical: false },
      { originalIndex: 1, id: 2, method: "eth_chainId", params: [], historical: false },
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(2)
      expect(outcome.items.every((item) => item.cap === "params")).toBe(true)
      expect(outcome.items[0]?.providerError.code).toBe(-32005)
    }
  })

  test("a proof-depth refusal over HTTP 413 regroups as params, not sickness", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32614, message: "eth_getProof is limited to a 10,000 range" },
        },
        {},
        413,
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_getProof", [
      "0x55d398326f99059ff775485246999027b3197955",
      [],
      "0x1000000",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("params")
      expect(outcome.items[0]?.providerError.code).toBe(-32614)
    }
  })

  test("a whole-response HTTP 429 parks the key as rate_limited", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        { code: -32005, message: "Too Many Requests", data: { see: "https://infura.io/dashboard" } },
        {},
        429,
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("rate_limited")
  })

  test("a gated trace method regroups as a method mismatch", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32601,
            message: "The method trace_transaction does not exist/is not available",
          },
        },
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "trace_transaction", [
      "0xc0ad5a928bb80f51ac47e321d63dd9208c04e4569471eaa08b9437b4a5de4a85",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("method")
    }
  })

  test("HTTP 401 is a misconfigured key, not a sick provider", async () => {
    const deps = makeTestDeps(capturingFetch("invalid project id", {}, 401))
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("misconfigured")
  })
})
