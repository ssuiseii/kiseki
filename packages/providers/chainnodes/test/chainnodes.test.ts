/**
 * Chainnodes conformance: defaults, costs, capability/limit
 * matchers, config shape, the shared per-account bucket, and
 * smoke calls through real pool adapters. Error strings are
 * copied verbatim from the live measurement (2026-12-17/18, one
 * free-tier Core account).
 */

import { describe, expect, test } from "vitest"
import {
  composeMatchers,
  createPoolAdapter,
  lookupCost,
  type CoreDeps,
  type JsonRpcError,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"
import { Context } from "cordis"
import { KisekiEngine } from "@kiseki/engine"
import { CHAINNODES_COSTS } from "../src/costs.js"
import { defaults, CHAINNODES_EXCLUDED_METHODS } from "../src/defaults.js"
import { matchChainnodesCapability } from "../src/errors.js"
import {
  ChainnodesProvider,
  Config,
  chainnodesInstanceName,
  chainnodesKeyLabel,
  chainnodesSharedBucket,
  CHAINNODES_DEFAULT_TIMEOUT_MS,
} from "../src/index.js"
import { chainnodesLimits, matchChainnodesLimitError } from "../src/limits.js"

const error = (code: number, message: string, data?: unknown): JsonRpcError => ({
  code,
  message,
  ...(data === undefined ? {} : { data }),
})

const adapterFor = (chain: "ethereum" | "base" | "optimism", deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: chainnodesInstanceName(undefined, chain),
    provider: instance.provider,
    package: "@kiseki/chainnodes",
    url_template: instance.url_template,
    apikeys: [
      {
        token: "test-key",
        label: chainnodesKeyLabel(undefined, 0),
        buckets: instance.buckets,
        sharedBucket: chainnodesSharedBucket(undefined),
      },
    ],
    methods: instance.methods,
    ...(instance.excludedMethods === undefined
      ? {}
      : { excludedMethods: instance.excludedMethods }),
    logsDepth: instance.logsDepth,
    stateDepth: instance.stateDepth,
    ...(instance.counts_batch_as_one_request === undefined
      ? {}
      : { counts_batch_as_one_request: instance.counts_batch_as_one_request }),
    timeout_ms: CHAINNODES_DEFAULT_TIMEOUT_MS,
  }
  return createPoolAdapter(cfg, deps, {
    costs: CHAINNODES_COSTS,
    matchCapability: matchChainnodesCapability,
    limits: chainnodesLimits(chain),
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

describe("Chainnodes defaults", () => {
  test("serves ethereum, base, and optimism, key in the URL path", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual(["base", "ethereum", "optimism"])
    expect(defaults.chains["ethereum"]![0]!.url_template).toBe(
      "https://mainnet.chainnodes.org/{apikey}",
    )
    expect(defaults.chains["base"]![0]!.url_template).toBe(
      "https://base-mainnet.chainnodes.org/{apikey}",
    )
    expect(defaults.chains["optimism"]![0]!.url_template).toBe(
      "https://optimism-mainnet.chainnodes.org/{apikey}",
    )
    for (const chain of ["ethereum", "base", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.provider).toBe("chainnodes")
      expect(defaults.chains[chain]![0]!.methods).toEqual(["eth_*", "net_*", "web3_*"])
    }
  })

  test("absent methods and the filter lifecycle are excluded on every chain", () => {
    for (const absent of [
      "eth_accounts",
      "eth_blobBaseFee",
      "eth_simulateV1",
      "eth_config",
      "eth_coinbase",
      "eth_mining",
      "eth_hashrate",
      "eth_subscribe",
    ]) {
      expect(CHAINNODES_EXCLUDED_METHODS).toContain(absent)
    }
    for (const filter of [
      "eth_newFilter",
      "eth_newBlockFilter",
      "eth_newPendingTransactionFilter",
      "eth_getFilterChanges",
      "eth_getFilterLogs",
      "eth_uninstallFilter",
    ]) {
      expect(CHAINNODES_EXCLUDED_METHODS).toContain(filter)
    }
    // No trace/debug/txpool surface is claimed at all.
    for (const chain of ["ethereum", "base", "optimism"] as const) {
      const methods = defaults.chains[chain]![0]!.methods
      expect(methods.some((m) => m.startsWith("trace_"))).toBe(false)
      expect(methods.some((m) => m.startsWith("debug_"))).toBe(false)
      expect(methods.some((m) => m.startsWith("txpool_"))).toBe(false)
    }
  })

  test("eth_getProof is excluded on base and optimism only", () => {
    expect(defaults.chains["ethereum"]![0]!.excludedMethods).toEqual(
      CHAINNODES_EXCLUDED_METHODS,
    )
    for (const chain of ["base", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.excludedMethods).toEqual([
        ...CHAINNODES_EXCLUDED_METHODS,
        "eth_getProof",
      ])
    }
  })

  test("depths: ethereum full archive, base sliding window, optimism fixed floor", () => {
    expect(defaults.chains["ethereum"]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["ethereum"]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["base"]![0]!.logsDepth).toBe(1_296_000)
    expect(defaults.chains["base"]![0]!.stateDepth).toBe(1_296_000)
    expect(defaults.chains["optimism"]![0]!.logsDepth).toBe(55_729_185)
    expect(defaults.chains["optimism"]![0]!.stateDepth).toBe(55_729_185)
  })

  test("bucket is the measured serialization budget, batch counts as one request", () => {
    for (const chain of ["ethereum", "base", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.buckets).toEqual([
        { capacity: 12, refill_per_second: 2.5 },
      ])
      expect(defaults.chains[chain]![0]!.counts_batch_as_one_request).toBe(true)
    }
  })
})

describe("Chainnodes costs", () => {
  test("every method costs 1: the bucket prices HTTP requests, not items", () => {
    expect(lookupCost(CHAINNODES_COSTS, "eth_blockNumber")).toBe(1)
    expect(lookupCost(CHAINNODES_COSTS, "eth_getLogs")).toBe(1)
    expect(lookupCost(CHAINNODES_COSTS, "eth_call")).toBe(1)
    expect(lookupCost(CHAINNODES_COSTS, "net_version")).toBe(1)
    expect(lookupCost(CHAINNODES_COSTS, "web3_sha3")).toBe(1)
  })

  test("a 100-item batch charges one credit, like one HTTP request", async () => {
    const seen: { url?: string; body?: unknown } = {}
    const batch = Array.from({ length: 100 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      result: "0x1",
    }))
    const deps = makeTestDeps(capturingFetch(batch, seen))
    const adapter = adapterFor("ethereum", deps)
    const state = deps.bucketRegistry.peek("chainnodes", "test-key")!
    expect(state.credits(0)).toEqual([12])
    const outcome = await adapter.attempt(
      {
        chain: "ethereum",
        items: Array.from({ length: 100 }, (_, i) => ({
          originalIndex: i,
          id: i + 1,
          method: "eth_blockNumber",
          params: [],
          historical: false,
        })),
        needsArchive: false,
        idempotency: "READ",
        timeoutMs: 10_000,
      },
      { attempt: 0, logger: { debug() {}, info() {}, warn() {}, error() {} }, now: () => 0 },
    )
    expect(outcome.kind).toBe("success")
    // One HTTP request, one credit — not one per item.
    expect(state.credits(0)).toEqual([11])
  })
})

describe("Chainnodes config shape", () => {
  test("accepts a key list with an account, and without one", () => {
    const parsed = Config.parse({
      account: "team-a",
      apikeys: ["k-1", "k-2"],
      chains: ["ethereum", "base", "optimism"],
    })
    expect(parsed.account).toBe("team-a")
    expect(parsed.apikeys).toEqual(["k-1", "k-2"])
    expect(Config.parse({ apikeys: ["k"], chains: ["base"] }).account).toBeUndefined()
  })

  test("rejects an empty key list, an empty chain list, and a non-slug account", () => {
    expect(() => Config.parse({ apikeys: [], chains: ["base"] })).toThrow()
    expect(() => Config.parse({ apikeys: ["k"], chains: [] })).toThrow()
    expect(() =>
      Config.parse({ account: "team a", apikeys: ["k"], chains: ["base"] }),
    ).toThrow()
  })

  test("instance names and key labels carry the account", () => {
    expect(chainnodesInstanceName(undefined, "base")).toBe("chainnodes-base")
    expect(chainnodesInstanceName("team-a", "base")).toBe("chainnodes-team-a-base")
    expect(chainnodesKeyLabel(undefined, 0)).toBe("chainnodes-default-a")
    expect(chainnodesKeyLabel("team-a", 1)).toBe("chainnodes-team-a-b")
    expect(chainnodesSharedBucket(undefined)).toBe("default")
    expect(chainnodesSharedBucket("team-a")).toBe("team-a")
  })

  test("the default attempt timeout covers the gateway's slow errors", () => {
    expect(CHAINNODES_DEFAULT_TIMEOUT_MS).toBe(20_000)
  })
})

describe("Chainnodes shared bucket per account", () => {
  test("apply puts every chain and key of one account on one bucket array", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const disposeA = ChainnodesProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["cn-a-1", "cn-a-2"],
      chains: ["ethereum", "base", "optimism"],
    })
    const disposeB = ChainnodesProvider.apply(ctx, {
      account: "team-b",
      apikeys: ["cn-b-1"],
      chains: ["base"],
    })
    const a1 = engine.buckets.peek("chainnodes", "cn-a-1")
    const a2 = engine.buckets.peek("chainnodes", "cn-a-2")
    const b1 = engine.buckets.peek("chainnodes", "cn-b-1")
    expect(a1).toBeDefined()
    expect(a2).toBeDefined()
    expect(b1).toBeDefined()
    // Same account, different keys: one serialization budget.
    expect(a1!.buckets).toBe(a2!.buckets)
    expect(a1!.credits(Date.now())).toEqual([12])
    // A different account is a different array.
    expect(a1!.buckets).not.toBe(b1!.buckets)
    disposeA()
    disposeB()
  })

  test("apply registers one adapter per chain; dispose unregisters them", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = ChainnodesProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["cn-a-1"],
      chains: ["ethereum", "base", "optimism"],
    })
    for (const chain of ["ethereum", "base", "optimism"] as const) {
      const name = `chainnodes-team-a-${chain}`
      expect(engine.adapter(name)).toBeDefined()
      const registered = engine.registry.get(name)
      expect(registered?.provider).toBe("chainnodes")
      expect(registered?.chains).toEqual([chain])
      expect(registered?.apikeys[0]?.label).toBe("chainnodes-team-a-a")
    }
    dispose()
    expect(engine.adapter("chainnodes-team-a-base")).toBeUndefined()
    expect(engine.registry.get("chainnodes-team-a-base")).toBeUndefined()
  })

  test("apply fails on an unserved chain", () => {
    const ctx = new Context()
    new KisekiEngine(ctx)
    expect(() =>
      ChainnodesProvider.apply(ctx, { apikeys: ["k"], chains: ["bsc"] }),
    ).toThrow(/chain not served in defaults: bsc/)
  })
})

describe("Chainnodes capability matcher", () => {
  test("-32601 is a method mismatch under both wordings", () => {
    expect(
      matchChainnodesCapability(error(-32601, "method not supported: trace_transaction"), false),
    ).toBe("method")
    expect(
      matchChainnodesCapability(
        error(-32601, "the method eth_newFilter does not exist/is not available"),
        false,
      ),
    ).toBe("method")
    expect(
      matchChainnodesCapability(
        error(-32601, "method ignored by upstream: method ignored by upstream configuration"),
        false,
      ),
    ).toBe("method")
  })

  test("406 websocket-only is a method mismatch", () => {
    expect(
      matchChainnodesCapability(
        error(406, "only supported on websocket/duplex connections"),
        false,
      ),
    ).toBe("method")
  })

  test("the batch-size rejection regroups as params, never as a method note", () => {
    // A 101-item batch says nothing about the methods it carries:
    // they answer fine in batches of 100 and as singles.
    expect(matchChainnodesCapability(error(-32606, "Batch size too big."), false)).toBe(
      "params",
    )
  })

  test("proof-window failures regroup as params", () => {
    expect(
      matchChainnodesCapability(
        error(-32602, "distance to target block exceeds maximum proof window"),
        true,
      ),
    ).toBe("params")
    expect(
      matchChainnodesCapability(
        error(
          -32000,
          "witness root 0xabc does not match header root 0xdef",
        ),
        true,
      ),
    ).toBe("params")
  })

  test("pruned-history answers regroup as params", () => {
    expect(
      matchChainnodesCapability(
        error(4444, "pruned history unavailable: requested 0, earliest available 70000000"),
        true,
      ),
    ).toBe("params")
    expect(
      matchChainnodesCapability(error(-32603, "upstream does not have the requested block yet"), true),
    ).toBe("params")
    expect(
      matchChainnodesCapability(error(-32603, "state at block #1 is pruned"), true),
    ).toBe("params")
    expect(
      matchChainnodesCapability(
        error(-32603, "no state found for block 0x0000000000000000000000000000000000000000000000000000000000000000"),
        true,
      ),
    ).toBe("params")
    expect(
      matchChainnodesCapability(
        error(-32603, "could not find l1 block info tx in the L2 block"),
        true,
      ),
    ).toBe("params")
    expect(
      matchChainnodesCapability(error(-32014, "block not found with number 0x645c276"), true),
    ).toBe("params")
    expect(
      matchChainnodesCapability(
        error(-32014, "block not found: hash 0x0000000000000000000000000000000000000000000000000000000000000000"),
        true,
      ),
    ).toBe("params")
  })

  test("-32014 overshoot regroups as params and never records an archive note", () => {
    const overshoot = error(
      -32014,
      "block not available: block not found for eth_getLogs, requested toBlock 26651529 is not yet available on the node (latestBlock: 26651527, finalizedBlock: 26651510)",
    )
    expect(matchChainnodesCapability(overshoot, true)).toBe("params")
    // The composed matcher is what the pool runs: on a historical
    // range the generic table would read "block not found" as an
    // archive proof. The provider verdict must win.
    const composed = composeMatchers(matchChainnodesCapability)
    expect(composed(overshoot, true)).toBe("params")
    // A state read at a future block is the same shield: regroup
    // without a note instead of poisoning the archive dimension.
    const future = error(-32014, "block not found: 26751529")
    expect(composed(future, true)).toBe("params")
    expect(composed(future, false)).toBe("params")
  })

  test("an exhausted-upstreams answer regroups as params", () => {
    expect(
      matchChainnodesCapability(
        error(-32603, "ErrUpstreamsExhausted: all upstream attempts failed (1 upstream not synced)"),
        false,
      ),
    ).toBe("params")
  })

  test("caller errors, domain answers, and limit errors stay null", () => {
    expect(
      matchChainnodesCapability(
        error(-32602, "Invalid params", "invalid string length at line 1 column 8"),
        false,
      ),
    ).toBeNull()
    expect(
      matchChainnodesCapability(
        error(-32602, "invalid argument 0: hex string has length 4, want 64 for common.Hash"),
        false,
      ),
    ).toBeNull()
    expect(
      matchChainnodesCapability(
        error(-32602, "invalid request url and/or body", {
          cause: "fromBlock (100) must be less than or equal to toBlock (50)",
        }),
        false,
      ),
    ).toBeNull()
    expect(matchChainnodesCapability(error(3, "execution reverted", "0x"), false)).toBeNull()
    expect(
      matchChainnodesCapability(
        error(-32600, "reading transaction object failed - rawTx: 0x00, error: error unmarshalling"),
        false,
      ),
    ).toBeNull()
    expect(
      matchChainnodesCapability(error(-32602, "failed to decode signed transaction"), false),
    ).toBeNull()
    // Limit errors belong to the limit matcher: claiming them here
    // would regroup a chunk that splitting can fix.
    expect(
      matchChainnodesCapability(error(-32605, "query requests 20001 blocks but max is 20000"), false),
    ).toBeNull()
    expect(
      matchChainnodesCapability(
        error(-32602, "query returns too many logs, narrow your filter: 20000"),
        false,
      ),
    ).toBeNull()
    expect(
      matchChainnodesCapability(
        error(-32012, "getLogs request exceeded max allowed range"),
        false,
      ),
    ).toBeNull()
  })
})

describe("Chainnodes limit profiles", () => {
  test("eth_getLogs limits follow the measured per-chain values", () => {
    const eth = chainnodesLimits("ethereum")
    expect(eth[0]!.method).toBe("eth_getLogs")
    expect(eth[0]!.maxBlockRange).toBe(20001)
    expect(eth[0]!.maxResults).toBe(20000)
    expect(eth[0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    const base = chainnodesLimits("base")
    expect(base[0]!.maxBlockRange).toBe(20001)
    expect(base[0]!.maxResults).toBe(20000)
    expect(base[0]!.logsDepth).toBe(1_296_000)
    expect(base[0]!.stateDepth).toBe(1_296_000)
    const op = chainnodesLimits("optimism")
    expect(op[0]!.maxBlockRange).toBe(20001)
    expect(op[0]!.maxResults).toBe(50000)
    expect(op[0]!.logsDepth).toBe(55_729_185)
    expect(() => chainnodesLimits("bsc")).toThrow(/no limit profile/)
  })

  test("ethereum declares the 128-block proof window; base/optimism do not", () => {
    const eth = chainnodesLimits("ethereum")
    const proof = eth.find((profile) => profile.method === "eth_getProof")
    expect(proof).toBeDefined()
    expect(proof!.stateDepth).toBe(128)
    for (const chain of ["base", "optimism"] as const) {
      expect(
        chainnodesLimits(chain).some((profile) => profile.method === "eth_getProof"),
      ).toBe(false)
    }
  })

  test("range errors are block_range limits", () => {
    expect(
      matchChainnodesLimitError(error(-32605, "query requests 20001 blocks but max is 20000")),
    ).toBe("block_range")
    expect(
      matchChainnodesLimitError(
        error(-32602, "query block range exceeds server limit, narrow your filter: 1000"),
      ),
    ).toBe("block_range")
  })

  test("result caps are result_count limits, including the optimism size cap", () => {
    expect(
      matchChainnodesLimitError(
        error(-32602, "query returns too many logs, narrow your filter: 20000"),
      ),
    ).toBe("result_count")
    expect(
      matchChainnodesLimitError(
        error(
          -32012,
          "request exceeded max allowed range: query exceeds max results 20000, retry with the range 71600000-71600340",
        ),
      ),
    ).toBe("result_count")
    expect(
      matchChainnodesLimitError(error(-32012, "getLogs request exceeded max allowed range")),
    ).toBe("result_count")
  })

  test("caller and archive errors are not splittable limits", () => {
    expect(
      matchChainnodesLimitError(error(-32602, "invalid request url and/or body")),
    ).toBeNull()
    expect(matchChainnodesLimitError(error(-32602, "Invalid params"))).toBeNull()
    expect(
      matchChainnodesLimitError(
        error(
          -32014,
          "block not available: block not found for eth_getLogs, requested toBlock 26651529 is not yet available on the node (latestBlock: 26651527, finalizedBlock: 26651510)",
        ),
      ),
    ).toBeNull()
    expect(
      matchChainnodesLimitError(
        error(4444, "pruned history unavailable: requested 0, earliest available 70000000"),
      ),
    ).toBeNull()
    expect(matchChainnodesLimitError(error(3, "execution reverted"))).toBeNull()
  })
})

describe("Chainnodes smoke through real adapters", () => {
  test("eth_blockNumber posts to the chain host with the key in the path", async () => {
    const seen: { url?: string; body?: unknown } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x196f2a1" }, seen),
    )
    const adapter = adapterFor("base", deps)
    const outcome = await smokeAdapter(adapter, "base", "eth_blockNumber")
    expect(seen.url).toBe("https://base-mainnet.chainnodes.org/test-key")
    expect(outcome.kind).toBe("success")
  })

  test("a single response under a gateway-assigned id still matches its item", async () => {
    // The gateway answers a single id:null request under a random
    // id of its own; the engine matches single-item responses by
    // position, so the answer is never lost.
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 987654321, result: "0x1" }, {}),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_chainId")
    expect(outcome.kind).toBe("success")
  })

  test("a batch over 100 items regroups every item as params", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        { jsonrpc: "2.0", id: null, error: { code: -32606, message: "Batch size too big." } },
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await adapter.attempt(
      {
        chain: "ethereum",
        items: [
          { originalIndex: 0, id: 1, method: "eth_blockNumber", params: [], historical: false },
          { originalIndex: 1, id: 2, method: "eth_chainId", params: [], historical: false },
        ],
        needsArchive: false,
        idempotency: "READ",
        timeoutMs: 10_000,
      },
      { attempt: 0, logger: { debug() {}, info() {}, warn() {}, error() {} }, now: () => 0 },
    )
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(2)
      expect(outcome.items.every((item) => item.cap === "params")).toBe(true)
      expect(outcome.items[0]?.providerError.code).toBe(-32606)
    }
  })

  test("a gateway-blocked trace method regroups as a method mismatch", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32601, message: "method not supported: trace_transaction" },
        },
        {},
      ),
    )
    const adapter = adapterFor("optimism", deps)
    const outcome = await smokeAdapter(adapter, "optimism", "trace_transaction", [
      "0x9977dea236b0b51d27a8cb007e2eab0bfeb507232728db93059b97b592260f66",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("method")
    }
  })

  test("a getLogs limit error passes the pool verbatim for the dispatcher to split", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32605, message: "query requests 20001 blocks but max is 20000" },
        },
        {},
      ),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_getLogs", [
      { fromBlock: "0x0", toBlock: "0x4e21" },
    ])
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) {
        expect(entry.error.code).toBe(-32605)
      }
    }
    // The dispatcher reads the same error through the limit profile.
    expect(
      matchChainnodesLimitError(error(-32605, "query requests 20001 blocks but max is 20000")),
    ).toBe("block_range")
  })

  test("HTTP 401 is a misconfigured key, not a sick provider", async () => {
    const deps = makeTestDeps(
      capturingFetch({ error: { code: 401, message: "invalid api key" } }, {}, 401),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("misconfigured")
  })
})
