/**
 * Validation Cloud conformance: defaults, costs, capability/limit
 * matchers, config shape, and smoke calls through real pool adapters.
 * Error fixtures are copied verbatim from the live measurement
 * (2026-12-11, seven rounds, 868 calls, one free-tier account).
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
import { VALIDATIONCLOUD_COSTS } from "../src/costs.js"
import { defaults, VALIDATIONCLOUD_EXCLUDED_METHODS } from "../src/defaults.js"
import { matchValidationcloudCapability } from "../src/errors.js"
import {
  matchValidationcloudLimitError,
  validationcloudLimits,
} from "../src/limits.js"
import { Context } from "cordis"
import { KisekiEngine } from "@kiseki/engine"
import {
  Config,
  ValidationcloudProvider,
  validationcloudInstanceName,
  validationcloudKeyLabel,
  validationcloudSharedBucket,
} from "../src/index.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

type VcChain = "ethereum" | "bsc" | "polygon" | "base" | "optimism"

const adapterFor = (chain: VcChain, deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: validationcloudInstanceName(undefined, chain),
    provider: instance.provider,
    package: "@kiseki/validationcloud",
    url_template: instance.url_template,
    apikeys: [
      {
        token: "test-key",
        label: validationcloudKeyLabel(undefined, chain),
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
    costs: VALIDATIONCLOUD_COSTS,
    matchCapability: matchValidationcloudCapability,
    limits: validationcloudLimits(chain),
  })
}

/** A fetch that captures the request URL and answers with `body`. */
const capturingFetch = (
  body: unknown,
  seen: { url?: string },
  status = 200,
): typeof fetch =>
  (async (input: unknown) => {
    seen.url = String(input)
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch

const jsonRpcErrorBody = (code: number, message: string, data?: string) => ({
  jsonrpc: "2.0",
  id: 1,
  error: { code, message, ...(data === undefined ? {} : { data }) },
})

describe("Validation Cloud defaults", () => {
  test("serves five chains, one key per chain, on the per-chain host", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual([
      "base",
      "bsc",
      "ethereum",
      "optimism",
      "polygon",
    ])
    for (const chain of ["ethereum", "bsc", "polygon", "base", "optimism"] as const) {
      const instance = defaults.chains[chain]![0]!
      expect(instance.url_template).toBe(
        `https://mainnet.${chain}.validationcloud.io/v1/{apikey}`,
      )
      expect(instance.provider).toBe("validationcloud")
    }
  })

  test("method lists are per-chain: trace only on ethereum/base, txpool_content not on base/optimism", () => {
    expect(defaults.chains["ethereum"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "trace_*",
      "debug_*",
      "txpool_content",
    ])
    expect(defaults.chains["base"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "trace_*",
      "debug_*",
    ])
    for (const chain of ["bsc", "polygon"] as const) {
      expect(defaults.chains[chain]![0]!.methods).toEqual([
        "eth_*",
        "net_*",
        "web3_*",
        "debug_*",
        "txpool_content",
      ])
    }
    expect(defaults.chains["optimism"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "debug_*",
    ])
  })

  test("the four universally rejected eth_* methods are excluded on every chain", () => {
    expect(VALIDATIONCLOUD_EXCLUDED_METHODS).toEqual([
      "eth_coinbase",
      "eth_mining",
      "eth_getUncleCountByNumber",
      "txpool_status",
    ])
    for (const chain of ["ethereum", "bsc", "polygon", "base", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.excludedMethods).toEqual(
        VALIDATIONCLOUD_EXCLUDED_METHODS,
      )
    }
  })

  test("archive depths: full for ethereum/bsc/base, split for polygon, 10k window for optimism", () => {
    for (const chain of ["ethereum", "bsc", "base"] as const) {
      expect(defaults.chains[chain]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    }
    // Logs back to genesis, state only the last 1,024 blocks.
    expect(defaults.chains["polygon"]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["polygon"]![0]!.stateDepth).toBe(1024)
    // Sliding window, conservative 10,000 (measured about 10,080).
    expect(defaults.chains["optimism"]![0]!.logsDepth).toBe(10_000)
    expect(defaults.chains["optimism"]![0]!.stateDepth).toBe(10_000)
  })

  test("bucket spec is 120 requests per second, shared per account", () => {
    for (const chain of ["ethereum", "bsc", "polygon", "base", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.buckets).toEqual([
        { capacity: 120, refill_per_second: 120 },
      ])
    }
  })
})

describe("Validation Cloud costs", () => {
  test("every method costs 1 credit: the bucket counts requests, not compute units", () => {
    // The documented CU table (eth_getLogs 80 CU, txpool_content 500 CU)
    // prices the monthly quota, not the 120 requests/second rate limit.
    // Pricing CU against a 120-credit bucket would throttle eth_getLogs
    // to about 1.5 requests per second. Pin the unit here.
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "eth_getLogs")).toBe(1)
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "eth_getBalance")).toBe(1)
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "trace_block")).toBe(1)
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "debug_traceTransaction")).toBe(1)
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "txpool_content")).toBe(1)
    expect(lookupCost(VALIDATIONCLOUD_COSTS, "eth_chainId")).toBe(1)
  })
})

describe("Validation Cloud config shape", () => {
  test("accepts a per-chain key map with an account, and without one", () => {
    const parsed = Config.parse({
      account: "team-a",
      apikeys: { ethereum: "k-eth", bsc: "k-bsc" },
      chains: ["ethereum", "bsc"],
    })
    expect(parsed.account).toBe("team-a")
    expect(parsed.apikeys).toEqual({ ethereum: "k-eth", bsc: "k-bsc" })
    const noAccount = Config.parse({
      apikeys: { ethereum: "k-eth" },
      chains: ["ethereum"],
    })
    expect(noAccount.account).toBeUndefined()
  })

  test("rejects an empty chain list, an empty key, and a non-slug account", () => {
    expect(() => Config.parse({ apikeys: { ethereum: "k" }, chains: [] })).toThrow()
    expect(() => Config.parse({ apikeys: { ethereum: "" }, chains: ["ethereum"] })).toThrow()
    expect(() =>
      Config.parse({ account: "team a", apikeys: { ethereum: "k" }, chains: ["ethereum"] }),
    ).toThrow()
  })

  test("instance names and key labels carry the chain and the account", () => {
    expect(validationcloudInstanceName(undefined, "ethereum")).toBe("validationcloud-ethereum")
    expect(validationcloudInstanceName("team-a", "ethereum")).toBe(
      "validationcloud-team-a-ethereum",
    )
    expect(validationcloudKeyLabel("team-a", "bsc")).toBe("validationcloud-team-a-bsc")
    expect(validationcloudKeyLabel(undefined, "polygon")).toBe("validationcloud-polygon")
    // Two accounts never share a name or a label for the same chain.
    expect(validationcloudInstanceName("team-a", "ethereum")).not.toBe(
      validationcloudInstanceName("team-b", "ethereum"),
    )
  })
})

describe("Validation Cloud shared bucket per account", () => {
  test("the group name is the account, or a fixed default without one", () => {
    expect(validationcloudSharedBucket("team-a")).toBe("team-a")
    expect(validationcloudSharedBucket("team-b")).toBe("team-b")
    expect(validationcloudSharedBucket(undefined)).toBe("default")
    expect(validationcloudSharedBucket("team-a")).not.toBe(
      validationcloudSharedBucket("team-b"),
    )
  })

  test("apply puts every chain of one account on one bucket array", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const disposeA = ValidationcloudProvider.apply(ctx, {
      account: "team-a",
      apikeys: { ethereum: "vc-a-eth", bsc: "vc-a-bsc" },
      chains: ["ethereum", "bsc"],
    })
    const disposeB = ValidationcloudProvider.apply(ctx, {
      account: "team-b",
      apikeys: { ethereum: "vc-b-eth" },
      chains: ["ethereum"],
    })
    const aEth = engine.buckets.peek("validationcloud", "vc-a-eth")
    const aBsc = engine.buckets.peek("validationcloud", "vc-a-bsc")
    const bEth = engine.buckets.peek("validationcloud", "vc-b-eth")
    expect(aEth).toBeDefined()
    expect(aBsc).toBeDefined()
    expect(bEth).toBeDefined()
    // Same account, different chains, different keys: one array.
    expect(aEth!.buckets).toBe(aBsc!.buckets)
    expect(aEth!.credits(Date.now())).toEqual([120])
    // A different account is a different array.
    expect(aEth!.buckets).not.toBe(bEth!.buckets)
    disposeA()
    disposeB()
  })

  test("apply without an account still shares one group across chains", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = ValidationcloudProvider.apply(ctx, {
      apikeys: { ethereum: "vc-eth", bsc: "vc-bsc" },
      chains: ["ethereum", "bsc"],
    })
    expect(engine.buckets.peek("validationcloud", "vc-eth")!.buckets).toBe(
      engine.buckets.peek("validationcloud", "vc-bsc")!.buckets,
    )
    dispose()
  })

  test("requests on one chain of an account spend the other chain's credits", async () => {
    const seen: { urls: string[] } = { urls: [] }
    const fetchImpl = (async (input: unknown) => {
      seen.urls.push(String(input))
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const adapterForAccount = (chain: VcChain, account: string | undefined, deps: CoreDeps) => {
      const instance = defaults.chains[chain]![0]!
      const cfg: ProviderInstanceConfig = {
        name: validationcloudInstanceName(account, chain),
        provider: instance.provider,
        package: "@kiseki/validationcloud",
        url_template: instance.url_template,
        apikeys: [
          {
            token: `vc-${account ?? "default"}-${chain}`,
            label: validationcloudKeyLabel(account, chain),
            buckets: instance.buckets,
            sharedBucket: validationcloudSharedBucket(account),
          },
        ],
        methods: instance.methods,
        logsDepth: instance.logsDepth,
        stateDepth: instance.stateDepth,
      }
      return createPoolAdapter(cfg, deps, {
        costs: VALIDATIONCLOUD_COSTS,
        matchCapability: matchValidationcloudCapability,
        limits: validationcloudLimits(chain),
      })
    }
    const deps = makeTestDeps(fetchImpl)
    const aEth = adapterForAccount("ethereum", "team-a", deps)
    const aBsc = adapterForAccount("bsc", "team-a", deps)
    const bEth = adapterForAccount("ethereum", "team-b", deps)

    expect(aEth.weight()).toBe(1)
    expect(aBsc.weight()).toBe(1)
    expect(bEth.weight()).toBe(1)

    // One request on team-a Ethereum: 119 of the shared 120 left, seen
    // identically from team-a BSC, while team-b is untouched.
    expect((await smokeAdapter(aEth, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(aEth.weight()).toBe(119 / 120)
    expect(aBsc.weight()).toBe(119 / 120)
    expect(bEth.weight()).toBe(1)

    // Each chain still sent with its own key.
    expect(seen.urls).toEqual([
      "https://mainnet.ethereum.validationcloud.io/v1/vc-team-a-ethereum",
    ])
    expect((await smokeAdapter(aBsc, "bsc", "eth_blockNumber")).kind).toBe("success")
    expect(seen.urls[1]).toBe("https://mainnet.bsc.validationcloud.io/v1/vc-team-a-bsc")
    expect(aEth.weight()).toBe(118 / 120)
  })
})

describe("Validation Cloud capability matcher", () => {
  test("-32601 with the not-found message is a method mismatch", () => {
    expect(
      matchValidationcloudCapability(
        error(-32601, "Method trace_transaction not found or not supported"),
        false,
      ),
    ).toBe("method")
    expect(
      matchValidationcloudCapability(error(-32601, "Method eth_coinbase not found or not supported"), false),
    ).toBe("method")
  })

  test("-32601 with any other message regroups without poisoning the method", () => {
    expect(
      matchValidationcloudCapability(error(-32601, "something else went wrong"), false),
    ).toBe("params")
  })

  test("Optimism prune (4444) and genesis no-state (-32603) are archive signals", () => {
    expect(
      matchValidationcloudCapability(
        error(4444, "pruned history unavailable: requested 160579735, earliest available 160669647"),
        true,
      ),
    ).toBe("archive")
    expect(
      matchValidationcloudCapability(
        error(-32603, "no state found for block 0x0000000000000000000000000000000000000000000000000000000000000000"),
        true,
      ),
    ).toBe("archive")
  })

  test("range, size, rate-limit and caller errors stay null (not capability)", () => {
    // BSC range limit: the limit matcher owns it.
    expect(
      matchValidationcloudCapability(error(-32005, "Exceeded max range limit for eth_getLogs: 1000"), false),
    ).toBeNull()
    // Response too big on the reth chains: a size cap, not a capability.
    expect(
      matchValidationcloudCapability(error(-32008, "Response is too big"), false),
    ).toBeNull()
    // Rate limit: no reclassification here.
    expect(
      matchValidationcloudCapability(
        error(-32077, "rate limit exceeded: requested amount exceeds bucket capacity"),
        false,
      ),
    ).toBeNull()
    // toBlock past the head and fromBlock > toBlock: caller errors.
    expect(
      matchValidationcloudCapability(
        error(-32602, "block range extends beyond current head block: requested 26602156, head 26602151"),
        false,
      ),
    ).toBeNull()
    expect(
      matchValidationcloudCapability(error(-32602, "invalid block range params"), false),
    ).toBeNull()
    // Polygon -32000 with a non-archive message is not an archive signal.
    expect(
      matchValidationcloudCapability(error(-32000, "invalid block range params"), false),
    ).toBeNull()
    expect(matchValidationcloudCapability(error(-32000, "filter not found"), false)).toBeNull()
  })
})

describe("Validation Cloud limit profile", () => {
  test("eth_getLogs limits follow the measured per-chain values", () => {
    const eth = validationcloudLimits("ethereum")[0]!
    expect(eth.maxBlockRange).toBe(100001)
    expect(eth.maxResults).toBe(20000)
    const bsc = validationcloudLimits("bsc")[0]!
    expect(bsc.maxBlockRange).toBe(1001)
    expect(bsc.maxResults).toBe(20000)
    const polygon = validationcloudLimits("polygon")[0]!
    expect(polygon.maxBlockRange).toBeNull()
    expect(polygon.maxResults).toBeNull()
    const base = validationcloudLimits("base")[0]!
    expect(base.maxBlockRange).toBe(100001)
    expect(base.maxResults).toBe(20000)
    const optimism = validationcloudLimits("optimism")[0]!
    expect(optimism.maxBlockRange).toBeNull()
    expect(optimism.maxResults).toBe(20000)
    expect(optimism.logsDepth).toBe(10_000)
  })

  test("unknown chain has no limit profile", () => {
    expect(() => validationcloudLimits("arbitrum")).toThrow(/no limit profile/)
  })

  test("BSC range (-32005) and ETH/Base range (-32602) are block_range limits", () => {
    expect(
      matchValidationcloudLimitError(error(-32005, "Exceeded max range limit for eth_getLogs: 1000")),
    ).toBe("block_range")
    expect(
      matchValidationcloudLimitError(error(-32602, "query exceeds max block range 100000")),
    ).toBe("block_range")
  })

  test("max-results is a result_count limit", () => {
    expect(
      matchValidationcloudLimitError(
        error(-32602, "query exceeds max results 20000, retry with the range 26601990-26602009"),
      ),
    ).toBe("result_count")
  })

  test("head, params, timeout and size errors are not splittable limits", () => {
    // toBlock past the head: splitting cannot fix an end past the head.
    expect(
      matchValidationcloudLimitError(
        error(-32602, "block range extends beyond current head block: requested 26602156, head 26602151"),
      ),
    ).toBeNull()
    expect(
      matchValidationcloudLimitError(error(-32602, "invalid block range params")),
    ).toBeNull()
    expect(
      matchValidationcloudLimitError(
        error(
          -32602,
          "Invalid params",
        ),
      ),
    ).toBeNull()
    // Giant Polygon scan timing out: a timeout, not a limit.
    expect(matchValidationcloudLimitError(error(-32002, "request timed out"))).toBeNull()
    // Response too big: a size cap, not a limit.
    expect(matchValidationcloudLimitError(error(-32008, "Response is too big"))).toBeNull()
    // Prune: belongs to the capability matcher, not here.
    expect(
      matchValidationcloudLimitError(
        error(4444, "pruned history unavailable: requested 160579735, earliest available 160669647"),
      ),
    ).toBeNull()
    // -32005 with any other message is not this provider's range limit.
    expect(matchValidationcloudLimitError(error(-32005, "something else"))).toBeNull()
  })
})

describe("Validation Cloud Cordis component", () => {
  test("apply registers one adapter per chain; dispose unregisters them", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = ValidationcloudProvider.apply(ctx, {
      account: "team-a",
      apikeys: { ethereum: "vc-eth", bsc: "vc-bsc" },
      chains: ["ethereum", "bsc"],
    })
    for (const chain of ["ethereum", "bsc"] as const) {
      const name = `validationcloud-team-a-${chain}`
      expect(engine.adapter(name)).toBeDefined()
      const registered = engine.registry.get(name)
      expect(registered?.provider).toBe("validationcloud")
      expect(registered?.chains).toEqual([chain])
      expect(registered?.apikeys).toHaveLength(1)
      expect(registered?.apikeys[0]?.label).toBe(name)
    }
    dispose()
    expect(engine.adapter("validationcloud-team-a-ethereum")).toBeUndefined()
    expect(engine.registry.get("validationcloud-team-a-ethereum")).toBeUndefined()
    expect(engine.adapter("validationcloud-team-a-bsc")).toBeUndefined()
  })

  test("apply fails on a chain without a key, and on an unserved chain", () => {
    const ctx = new Context()
    new KisekiEngine(ctx)
    expect(() =>
      ValidationcloudProvider.apply(ctx, {
        apikeys: { ethereum: "vc-eth" },
        chains: ["ethereum", "bsc"],
      }),
    ).toThrow(/no apikey configured for chain bsc/)
    expect(() =>
      ValidationcloudProvider.apply(ctx, {
        apikeys: { arbitrum: "vc-arb" },
        chains: ["arbitrum"],
      }),
    ).toThrow(/chain not served in defaults: arbitrum/)
  })
})

describe("Validation Cloud smoke through real adapters", () => {
  test("eth_blockNumber posts to the per-chain host with the key in the path", async () => {
    const seen: { url?: string } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }, seen),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(seen.url).toBe("https://mainnet.ethereum.validationcloud.io/v1/test-key")
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries[0]?.ok).toBe(true)
      if (outcome.entries[0]?.ok) expect(outcome.entries[0].result).toBe("0x1955a59")
    }
  })

  test("optimism adapter posts to the optimism host", async () => {
    const seen: { url?: string } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x993caf1" }, seen),
    )
    const adapter = adapterFor("optimism", deps)
    const outcome = await smokeAdapter(adapter, "optimism", "eth_blockNumber")
    expect(seen.url).toBe("https://mainnet.optimism.validationcloud.io/v1/test-key")
    expect(outcome.kind).toBe("success")
  })

  test("HTTP 401 with a plain-text body is a misconfigured key, not a sick provider", async () => {
    const deps = makeTestDeps(capturingFetch("invalid api key", {}, 401))
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("misconfigured")
  })

  test("Optimism prune (4444) regroups as an archive mismatch", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        jsonRpcErrorBody(
          4444,
          "pruned history unavailable: requested 160579735, earliest available 160669647",
        ),
        {},
      ),
    )
    const adapter = adapterFor("optimism", deps)
    const outcome = await smokeAdapter(adapter, "optimism", "eth_getBalance", [
      "0x0000000000000000000000000000000000000000",
      "0x993a8d7",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(1)
      expect(outcome.items[0]?.cap).toBe("archive")
      expect(outcome.items[0]?.providerError.code).toBe(4444)
    }
  })

  test("method-not-found (-32601) regroups as a method mismatch", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        jsonRpcErrorBody(
          -32601,
          "Method trace_transaction not found or not supported",
          "See https://docs.validationcloud.io for more information on supported methods",
        ),
        {},
      ),
    )
    const adapter = adapterFor("optimism", deps)
    const outcome = await smokeAdapter(adapter, "optimism", "trace_transaction", [
      "0x0000000000000000000000000000000000000000000000000000000000000001",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(1)
      expect(outcome.items[0]?.cap).toBe("method")
    }
  })

  test("toBlock past the head is a final domain error, not a regroup", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        jsonRpcErrorBody(
          -32602,
          "block range extends beyond current head block: requested 26602156, head 26602151",
        ),
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_getLogs", [
      { fromBlock: "0x1955a38", toBlock: "0x1955a7c" },
    ])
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
})
