/**
 * Nodeflare conformance: defaults, costs, capability/limit matchers,
 * config shape, the two internal-transactions routes (Parity on
 * Ethereum, a three-step callTracer plan on BSC), cross-format
 * identity, and smoke calls through real pool adapters. Error
 * strings and trace fixtures are copied from the live measurement
 * (2026-12-17, one free-tier account); trace payloads are trimmed
 * only in the fields the mapping never reads (`input`, `output`,
 * `init`, `code`). Transaction context (block number, index) comes
 * from the same measurement; block timestamps in the fixtures are
 * synthetic — the mapping only converts them to ISO form.
 */

import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import {
  createPoolAdapter,
  lookupCost,
  parseCanonicalResult,
  type CoreDeps,
  type JsonRpcError,
  type ProviderInstanceConfig,
  type RpcRequestResult,
} from "@kiseki/engine"
import { checkTranslation, makeTestDeps, smokeAdapter } from "@kiseki/testkit"
import { Context } from "cordis"
import { KisekiEngine } from "@kiseki/engine"
import { NODEFLARE_COSTS } from "../src/costs.js"
import {
  defaults,
  NODEFLARE_BSC_EXCLUDED_METHODS,
  NODEFLARE_ETHEREUM_EXCLUDED_METHODS,
} from "../src/defaults.js"
import { matchNodeflareCapability } from "../src/errors.js"
import {
  Config,
  NodeflareProvider,
  nodeflareInstanceName,
  nodeflareKeyLabel,
  nodeflareSharedBucket,
} from "../src/index.js"
import { matchNodeflareLimitError, nodeflareLimits } from "../src/limits.js"
import { NODEFLARE_TRANSLATIONS } from "../src/translate.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as unknown

type ContextEntry = { hash: string; blockNumber: number; transactionIndex: number }
const CONTEXT = fixture("context") as Record<string, ContextEntry>

const hex = (value: number): string => `0x${value.toString(16)}`

/** 2025-12-17T12:54:24Z; synthetic, only its ISO form is asserted. */
const BLOCK_TIMESTAMP = "0x6942a800"
const BLOCK_TIMESTAMP_ISO = "2025-12-17T12:54:24.000Z"

const txFixture = (kind: string) => ({
  hash: CONTEXT[kind]!.hash,
  blockNumber: hex(CONTEXT[kind]!.blockNumber),
  transactionIndex: hex(CONTEXT[kind]!.transactionIndex),
})

const blockFixture = (kind: string) => ({
  number: hex(CONTEXT[kind]!.blockNumber),
  timestamp: BLOCK_TIMESTAMP,
})

type InternalTx = {
  index: number
  from: string
  to: string | null
  createdContract: string | null
  type: string
  success: boolean
  error: string | null
  gasLimit: string
  value: { value: string; valueRaw: string }
  timestamp?: string
  blockNumber: string
  transactionIndex: number
}

const bscResults = (kind: string, fixtureKind: string): unknown[] => [
  txFixture(kind),
  fixture(`calltracer-${fixtureKind}`),
  blockFixture(kind),
]

const translateBsc = (kind: string, fixtureKind: string, extra: Record<string, unknown> = {}) =>
  checkTranslation(
    NODEFLARE_TRANSLATIONS[0]!,
    [{ transactionHash: CONTEXT[kind]!.hash, ...extra }],
    "bsc",
    bscResults(kind, fixtureKind),
  ) as { internalTransactions: InternalTx[]; nextPage: string | null; transactionHash: string }

const translateEthParity = (kind: string, fixtureKind: string, extra: Record<string, unknown> = {}) =>
  checkTranslation(
    NODEFLARE_TRANSLATIONS[0]!,
    [{ transactionHash: CONTEXT[kind]!.hash, ...extra }],
    "ethereum",
    [fixture(`parity-${fixtureKind}`)],
  ) as { internalTransactions: InternalTx[]; nextPage: string | null; transactionHash: string }

/** All pages of one translation, concatenated. */
const allPages = (
  translate: (extra: Record<string, unknown>) => {
    internalTransactions: InternalTx[]
    nextPage: string | null
  },
): InternalTx[] => {
  const items: InternalTx[] = []
  let nextPage: string | null = null
  do {
    const page = translate(nextPage === null ? {} : { nextPage })
    items.push(...page.internalTransactions)
    nextPage = page.nextPage
  } while (nextPage !== null)
  return items
}

/** The same items with the BSC-only timestamp removed. */
const withoutTimestamp = (items: InternalTx[]): InternalTx[] =>
  items.map(({ timestamp: _timestamp, ...rest }) => rest)

const adapterFor = (chain: "ethereum" | "bsc", deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: nodeflareInstanceName(undefined, chain),
    provider: instance.provider,
    package: "@kiseki/nodeflare",
    url_template: instance.url_template,
    apikeys: [
      {
        token: "test-key",
        label: nodeflareKeyLabel(undefined, 0),
        buckets: instance.buckets,
        sharedBucket: nodeflareSharedBucket(undefined),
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
  }
  return createPoolAdapter(cfg, deps, {
    costs: NODEFLARE_COSTS,
    matchCapability: matchNodeflareCapability,
    limits: nodeflareLimits(chain),
    translations: NODEFLARE_TRANSLATIONS,
  })
}

/** A fetch that answers per JSON-RPC method and records the calls. */
const scriptedFetch = (
  answers: Record<string, unknown>,
  calls: { url: string; method: string; params: unknown }[],
): typeof fetch =>
  (async (input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown; id: unknown }
    calls.push({ url: String(input), method: body.method, params: body.params })
    const result = answers[body.method]
    const payload =
      result !== undefined && typeof result === "object" && result !== null && "error" in result
        ? { jsonrpc: "2.0", id: body.id, error: (result as { error: unknown }).error }
        : { jsonrpc: "2.0", id: body.id, result: result ?? null }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

describe("Nodeflare defaults", () => {
  test("serves ethereum and bsc behind the key-in-path URLs", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual(["bsc", "ethereum"])
    expect(defaults.chains["bsc"]![0]!.url_template).toBe("https://rpc.nodeflare.app/bnb/v1/{apikey}")
    expect(defaults.chains["ethereum"]![0]!.url_template).toBe("https://rpc.nodeflare.app/eth/v1/{apikey}")
    for (const chain of ["ethereum", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.provider).toBe("nodeflare")
      expect(defaults.chains[chain]![0]!.counts_batch_as_one_request).toBe(true)
      expect(defaults.chains[chain]![0]!.buckets).toEqual([
        { capacity: 10, refill_per_second: 10 },
      ])
    }
  })

  test("bsc claims the geth surface without trace_*; ethereum names its measured methods", () => {
    expect(defaults.chains["bsc"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "debug_*",
      "txpool_*",
    ])
    expect(defaults.chains["ethereum"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "debug_traceTransaction",
      "trace_transaction",
      "trace_filter",
    ])
  })

  test("receipt methods are excluded on both chains: receipts are pruned inside the state window", () => {
    for (const excluded of [NODEFLARE_BSC_EXCLUDED_METHODS, NODEFLARE_ETHEREUM_EXCLUDED_METHODS]) {
      expect(excluded).toContain("eth_getTransactionReceipt")
      expect(excluded).toContain("eth_getBlockReceipts")
      expect(excluded).toContain("eth_subscribe")
    }
    expect(NODEFLARE_BSC_EXCLUDED_METHODS).toContain("eth_hashrate")
    expect(NODEFLARE_BSC_EXCLUDED_METHODS).toContain("eth_coinbase")
    expect(defaults.chains["bsc"]![0]!.excludedMethods).toEqual(NODEFLARE_BSC_EXCLUDED_METHODS)
    expect(defaults.chains["ethereum"]![0]!.excludedMethods).toEqual(
      NODEFLARE_ETHEREUM_EXCLUDED_METHODS,
    )
  })

  test("bsc depths sit under the measured floors; ethereum is full archive", () => {
    expect(defaults.chains["bsc"]![0]!.logsDepth).toBe(70_000_000)
    expect(defaults.chains["bsc"]![0]!.stateDepth).toBe(1_500_000)
    expect(defaults.chains["ethereum"]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["ethereum"]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
  })
})

describe("Nodeflare costs", () => {
  test("every method costs 1 credit: the bucket counts requests, not documented units", () => {
    expect(lookupCost(NODEFLARE_COSTS, "debug_traceTransaction")).toBe(1)
    expect(lookupCost(NODEFLARE_COSTS, "trace_transaction")).toBe(1)
    expect(lookupCost(NODEFLARE_COSTS, "eth_getLogs")).toBe(1)
    expect(lookupCost(NODEFLARE_COSTS, "txpool_content")).toBe(1)
  })
})

describe("Nodeflare config shape", () => {
  test("accepts a key list with an account, and without one", () => {
    const parsed = Config.parse({
      account: "team-a",
      apikeys: ["k-1", "k-2"],
      chains: ["ethereum", "bsc"],
    })
    expect(parsed.account).toBe("team-a")
    expect(Config.parse({ apikeys: ["k"], chains: ["bsc"] }).account).toBeUndefined()
  })

  test("rejects an empty key list, an empty chain list, and a non-slug account", () => {
    expect(() => Config.parse({ apikeys: [], chains: ["bsc"] })).toThrow()
    expect(() => Config.parse({ apikeys: ["k"], chains: [] })).toThrow()
    expect(() => Config.parse({ account: "team a", apikeys: ["k"], chains: ["bsc"] })).toThrow()
  })

  test("instance names and key labels carry the account", () => {
    expect(nodeflareInstanceName(undefined, "bsc")).toBe("nodeflare-bsc")
    expect(nodeflareInstanceName("team-a", "bsc")).toBe("nodeflare-team-a-bsc")
    expect(nodeflareKeyLabel(undefined, 0)).toBe("nodeflare-default-a")
    expect(nodeflareKeyLabel("team-a", 1)).toBe("nodeflare-team-a-b")
    expect(nodeflareSharedBucket(undefined)).toBe("default")
    expect(nodeflareSharedBucket("team-a")).toBe("team-a")
  })
})

describe("Nodeflare shared bucket per account", () => {
  test("apply puts every chain and key of one account on one bucket array", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const disposeA = NodeflareProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["nf-a-1", "nf-a-2"],
      chains: ["ethereum", "bsc"],
    })
    const disposeB = NodeflareProvider.apply(ctx, {
      account: "team-b",
      apikeys: ["nf-b-1"],
      chains: ["bsc"],
    })
    const a1 = engine.buckets.peek("nodeflare", "nf-a-1")
    const a2 = engine.buckets.peek("nodeflare", "nf-a-2")
    const b1 = engine.buckets.peek("nodeflare", "nf-b-1")
    expect(a1).toBeDefined()
    expect(a2).toBeDefined()
    expect(b1).toBeDefined()
    expect(a1!.buckets).toBe(a2!.buckets)
    expect(a1!.credits(Date.now())).toEqual([10])
    expect(a1!.buckets).not.toBe(b1!.buckets)
    disposeA()
    disposeB()
  })

  test("apply registers one adapter per chain; dispose unregisters them", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = NodeflareProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["nf-a-1"],
      chains: ["ethereum", "bsc"],
    })
    for (const chain of ["ethereum", "bsc"] as const) {
      const name = `nodeflare-team-a-${chain}`
      expect(engine.adapter(name)).toBeDefined()
      const registered = engine.registry.get(name)
      expect(registered?.provider).toBe("nodeflare")
      expect(registered?.chains).toEqual([chain])
      expect(registered?.apikeys[0]?.label).toBe("nodeflare-team-a-a")
    }
    dispose()
    expect(engine.adapter("nodeflare-team-a-bsc")).toBeUndefined()
    expect(engine.registry.get("nodeflare-team-a-bsc")).toBeUndefined()
  })

  test("apply fails on an unserved chain", () => {
    const ctx = new Context()
    new KisekiEngine(ctx)
    expect(() =>
      NodeflareProvider.apply(ctx, { apikeys: ["k"], chains: ["arbitrum"] }),
    ).toThrow(/chain not served in defaults: arbitrum/)
  })
})

describe("Nodeflare capability matcher", () => {
  test("-32601 with a missing-method message is a method mismatch", () => {
    expect(
      matchNodeflareCapability(
        error(-32601, "the method trace_transaction does not exist/is not available"),
        false,
      ),
    ).toBe("method")
    expect(matchNodeflareCapability(error(-32601, "notifications not supported"), false)).toBe("method")
  })

  test("-32601 with any other message regroups without poisoning the method", () => {
    expect(matchNodeflareCapability(error(-32601, "something else went wrong"), false)).toBe("params")
  })

  test("'header not found' is an archive mismatch", () => {
    expect(matchNodeflareCapability(error(-32000, "header not found"), false)).toBe("archive")
  })

  test("domain errors and generic-table archive wording stay null", () => {
    // A missing transaction is a domain answer, not a capability statement.
    expect(matchNodeflareCapability(error(-32000, "transaction not found"), false)).toBeNull()
    // The generic table already claims this as archive; the provider
    // matcher must not shadow it (the smoke test below proves the
    // regroup still happens).
    expect(
      matchNodeflareCapability(error(-32000, "historical state is not available"), false),
    ).toBeNull()
    expect(
      matchNodeflareCapability(error(-32000, "etherbase must be explicitly specified"), false),
    ).toBeNull()
    expect(matchNodeflareCapability(error(-32602, "invalid block range params"), false)).toBeNull()
  })
})

describe("Nodeflare limit profile", () => {
  test("eth_getLogs limits follow the measured per-chain values", () => {
    const bsc = nodeflareLimits("bsc")[0]!
    expect(bsc.maxBlockRange).toBe(5001)
    expect(bsc.maxResults).toBe(50000)
    expect(bsc.logsDepth).toBe(70_000_000)
    expect(bsc.stateDepth).toBe(1_500_000)
    const eth = nodeflareLimits("ethereum")[0]!
    expect(eth.maxBlockRange).toBe(100001)
    expect(eth.maxResults).toBe(20000)
    expect(eth.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(() => nodeflareLimits("arbitrum")).toThrow(/no limit profile/)
  })

  test("range and result errors split on both chains", () => {
    expect(matchNodeflareLimitError(error(-32602, "exceed maximum block range 5000"))).toBe("block_range")
    expect(matchNodeflareLimitError(error(-32602, "query exceeds max block range 100000"))).toBe("block_range")
    expect(
      matchNodeflareLimitError(
        error(-32602, "query exceeds max results 20000, retry with the range 100-200"),
      ),
    ).toBe("result_count")
  })

  test("caller errors and archive errors are not splittable limits", () => {
    expect(matchNodeflareLimitError(error(-32602, "invalid block range params"))).toBeNull()
    expect(matchNodeflareLimitError(error(-32000, "header not found"))).toBeNull()
    expect(matchNodeflareLimitError(error(-32000, "transaction not found"))).toBeNull()
  })
})

describe("Nodeflare BSC plan shape", () => {
  const translation = NODEFLARE_TRANSLATIONS[0]!

  test("ethereum builds a single trace_transaction step", () => {
    expect(
      translation.buildRpcPlan!([{ transactionHash: CONTEXT["swap"]!.hash }], "ethereum"),
    ).toEqual({ method: "trace_transaction", params: [CONTEXT["swap"]!.hash] })
  })

  test("bsc builds tx, then a trace step built from the tx, then the block", () => {
    const plan = translation.buildRpcPlan!(
      [{ transactionHash: CONTEXT["swap"]!.hash }],
      "bsc",
    ) as RpcRequestResult[]
    expect(plan).toHaveLength(3)
    expect(plan[0]).toEqual({
      method: "eth_getTransactionByHash",
      params: [CONTEXT["swap"]!.hash],
    })
    const step2 = plan[1] as unknown as (previous: unknown[]) => unknown
    expect(step2([txFixture("swap")])).toEqual({
      method: "debug_traceTransaction",
      params: [CONTEXT["swap"]!.hash, { tracer: "callTracer" }],
    })
    const step3 = plan[2] as unknown as (previous: unknown[]) => unknown
    expect(step3([txFixture("swap"), fixture("calltracer-swap")])).toEqual({
      method: "eth_getBlockByNumber",
      params: [hex(CONTEXT["swap"]!.blockNumber), false],
    })
  })

  test("a missing or pending transaction ends the plan early", () => {
    const plan = translation.buildRpcPlan!(
      [{ transactionHash: CONTEXT["swap"]!.hash }],
      "bsc",
    ) as RpcRequestResult[]
    const step2 = plan[1] as unknown as (previous: unknown[]) => unknown
    expect(step2([null])).toEqual({ done: true })
    expect(
      step2([{ hash: CONTEXT["swap"]!.hash, blockNumber: null, transactionIndex: null }]),
    ).toEqual({ done: true })
  })

  test("pageSize above 50 is invalid params; a foreign cursor regroups", () => {
    expect(
      translation.buildRpcPlan!([{ transactionHash: CONTEXT["swap"]!.hash, pageSize: 51 }], "bsc"),
    ).toBeUndefined()
    expect(
      translation.buildRpcPlan!(
        [{ transactionHash: CONTEXT["swap"]!.hash, nextPage: "tatum-internal-by-transaction:4" }],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage" })
    expect(translation.buildRpcPlan!([{ transactionHash: "0x1234" }], "bsc")).toBeUndefined()
  })

  test("an early-ended plan raises the canonical not-found error", () => {
    expect(() =>
      translation.mapResponse([null], [{ transactionHash: CONTEXT["swap"]!.hash }], "bsc"),
    ).toThrowError(expect.objectContaining({ name: "CanonicalDomainError" }))
    try {
      translation.mapResponse([null], [{ transactionHash: CONTEXT["swap"]!.hash }], "bsc")
    } catch (thrown) {
      const domain = thrown as { error: JsonRpcError }
      expect(domain.error.code).toBe(-32603)
      expect(domain.error.message).toBe("Not found")
      expect(domain.error.data).toEqual({ message: "Not found" })
    }
  })

  test("a missing transaction on ethereum raises the same not-found error", () => {
    expect(() =>
      translation.mapResponse([null], [{ transactionHash: CONTEXT["swap"]!.hash }], "ethereum"),
    ).toThrowError(expect.objectContaining({ name: "CanonicalDomainError" }))
  })
})

describe("Nodeflare BSC callTracer translation", () => {
  test("plain transfer, token transfer, contract call, and creation have no internal transactions", () => {
    for (const kind of ["plainTransfer", "tokenTx", "contractCall", "creation"] as const) {
      const result = translateBsc(kind, kind)
      expect(result.internalTransactions).toEqual([])
      expect(result.nextPage).toBeNull()
      expect(result.transactionHash).toBe(CONTEXT[kind]!.hash)
    }
  })

  test("swap: nine internal calls, newest-first, 1-based indexes, with timestamp", () => {
    const result = translateBsc("swap", "swap")
    expect(result.internalTransactions).toHaveLength(9)
    expect(result.internalTransactions.map((item) => item.index)).toEqual([
      9, 8, 7, 6, 5, 4, 3, 2, 1,
    ])
    const first = result.internalTransactions.find((item) => item.index === 1)!
    expect(first.from).toBe("0x10ed43c718714eb63d5aa57b78b54704e256024e")
    expect(first.to).toBe("0x55d398326f99059ff775485246999027b3197955")
    expect(first.type).toBe("call")
    expect(first.gasLimit).toBe("0x1df9b")
    expect(first.success).toBe(true)
    expect(first.blockNumber).toBe(hex(CONTEXT["swap"]!.blockNumber))
    expect(first.transactionIndex).toBe(CONTEXT["swap"]!.transactionIndex)
    expect(first.timestamp).toBe(BLOCK_TIMESTAMP_ISO)
  })

  test("failed: reverted frames match the explorer's success/error exactly", () => {
    const result = translateBsc("failed", "failed")
    expect(result.internalTransactions).toHaveLength(6)
    // The fixture's callTracer frames carry "execution reverted" on
    // three frames (indexes 3, 4, 5 in depth-first order); canonical
    // success/error match the explorer translation, which reports
    // success:true and error:null even for reverted frames, so
    // frame errors are intentionally not surfaced.
    for (const item of result.internalTransactions) {
      expect(item.success).toBe(true)
      expect(item.error).toBeNull()
    }
    const reverted = result.internalTransactions.filter((item) =>
      [3, 4, 5].includes(item.index),
    )
    expect(reverted).toHaveLength(3)
    expect(reverted.every((item) => item.success && item.error === null)).toBe(true)
  })

  test("internal create: the precompile frame drops, the create2 frame stays", () => {
    const all = allPages((extra) => translateBsc("internalCreate", "internal-create", extra))
    // 82 frames minus the root minus one ecrecover frame.
    expect(all).toHaveLength(80)
    const create = all.find((item) => item.type === "create2")!
    expect(create.to).toBeNull()
    expect(create.createdContract).toBe("0xf567b29c90163555356b64cdc7ab3fef5f92ffff")
    expect(create.success).toBe(true)
    expect(all.every((item) => item.to !== "0x0000000000000000000000000000000000000001")).toBe(true)
  })

  test("delegatecall fixture: three precompile frames drop, 95 stay", () => {
    const all = allPages((extra) => translateBsc("delegatecall", "frame-delegatecall", extra))
    // 99 frames minus the root minus three ecrecover frames.
    expect(all).toHaveLength(95)
    expect(all.some((item) => item.type === "delegatecall")).toBe(true)
  })

  test("paging slices the sorted list under the nodeflare cursor namespace", () => {
    const result = translateBsc("swap", "swap", { pageSize: 4 })
    expect(result.internalTransactions.map((item) => item.index)).toEqual([9, 8, 7, 6])
    expect(result.nextPage).toBe("nodeflare-internal-by-transaction:4")
    const page3 = translateBsc("swap", "swap", {
      pageSize: 4,
      nextPage: "nodeflare-internal-by-transaction:8",
    })
    expect(page3.internalTransactions.map((item) => item.index)).toEqual([1])
    expect(page3.nextPage).toBeNull()
  })
})

describe("Parity and callTracer routes agree", () => {
  test("swap: identical lists apart from the BSC-only timestamp", () => {
    const parity = translateEthParity("swap", "swap")
    const callTracer = translateBsc("swap", "swap")
    expect(parity.internalTransactions).toHaveLength(9)
    expect(parity.internalTransactions.every((item) => item.timestamp === undefined)).toBe(true)
    expect(withoutTimestamp(callTracer.internalTransactions)).toEqual(parity.internalTransactions)
  })

  test("failed: reverted frames produce the same list from both trace formats", () => {
    const parity = translateEthParity("failed", "failed")
    const callTracer = translateBsc("failed", "failed")
    expect(withoutTimestamp(callTracer.internalTransactions)).toEqual(parity.internalTransactions)
  })

  test("internal create: the precompile drop equalizes 81 Parity traces and 82 callTracer frames", () => {
    const parity = allPages((extra) => translateEthParity("internalCreate", "internal-create", extra))
    const callTracer = allPages((extra) => translateBsc("internalCreate", "internal-create", extra))
    expect(parity).toHaveLength(80)
    expect(withoutTimestamp(callTracer)).toEqual(parity)
  })

  test("delegatecall: the precompile drop equalizes 96 Parity traces and 99 callTracer frames", () => {
    const parity = allPages((extra) => translateEthParity("delegatecall", "frame-delegatecall", extra))
    const callTracer = allPages((extra) => translateBsc("delegatecall", "frame-delegatecall", extra))
    expect(parity).toHaveLength(95)
    expect(withoutTimestamp(callTracer)).toEqual(parity)
  })
})

describe("Nodeflare smoke through real adapters", () => {
  test("bsc internal transactions run the three-step plan against the bnb URL", async () => {
    const calls: { url: string; method: string; params: unknown }[] = []
    const deps = makeTestDeps(
      scriptedFetch(
        {
          eth_getTransactionByHash: txFixture("swap"),
          debug_traceTransaction: fixture("calltracer-swap"),
          eth_getBlockByNumber: blockFixture("swap"),
        },
        calls,
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(
      adapter,
      "bsc",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: CONTEXT["swap"]!.hash }],
    )
    expect(calls.map((call) => call.method)).toEqual([
      "eth_getTransactionByHash",
      "debug_traceTransaction",
      "eth_getBlockByNumber",
    ])
    expect(calls[0]?.url).toBe("https://rpc.nodeflare.app/bnb/v1/test-key")
    expect(calls[1]?.params).toEqual([CONTEXT["swap"]!.hash, { tracer: "callTracer" }])
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(true)
      if (entry.ok) {
        const parsed = parseCanonicalResult(
          "kiseki_getInternalTransactionsByTransaction",
          entry.result,
        )!
        expect(parsed.internalTransactions).toHaveLength(9)
        expect(parsed.chain).toBe("bsc")
        expect(parsed.internalTransactions[0]?.timestamp).toBe(BLOCK_TIMESTAMP_ISO)
      }
    }
  })

  test("a missing bsc transaction stops after one call and answers not-found", async () => {
    const calls: { url: string; method: string; params: unknown }[] = []
    const deps = makeTestDeps(scriptedFetch({ eth_getTransactionByHash: null }, calls))
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(
      adapter,
      "bsc",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: CONTEXT["swap"]!.hash }],
    )
    expect(calls).toHaveLength(1)
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) {
        expect(entry.error.code).toBe(-32603)
        expect(entry.error.message).toBe("Not found")
        expect(entry.final).toBe(true)
      }
    }
  })

  test("a trace below the state floor regroups as an archive mismatch", async () => {
    const calls: { url: string; method: string; params: unknown }[] = []
    const deps = makeTestDeps(
      scriptedFetch(
        {
          eth_getTransactionByHash: txFixture("swap"),
          debug_traceTransaction: {
            error: { code: -32000, message: "historical state is not available" },
          },
        },
        calls,
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(
      adapter,
      "bsc",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: CONTEXT["swap"]!.hash }],
    )
    // The block step never runs: the step-2 verdict ends the item.
    expect(calls.map((call) => call.method)).toEqual([
      "eth_getTransactionByHash",
      "debug_traceTransaction",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("archive")
    }
  })

  test("ethereum internal transactions run one trace_transaction call", async () => {
    const calls: { url: string; method: string; params: unknown }[] = []
    const deps = makeTestDeps(
      scriptedFetch({ trace_transaction: fixture("parity-swap") }, calls),
    )
    const adapter = adapterFor("ethereum", deps)
    const outcome = await smokeAdapter(
      adapter,
      "ethereum",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: CONTEXT["swap"]!.hash }],
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://rpc.nodeflare.app/eth/v1/test-key")
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      const entry = outcome.entries[0]!
      if (entry.ok) {
        const parsed = parseCanonicalResult(
          "kiseki_getInternalTransactionsByTransaction",
          entry.result,
        )!
        expect(parsed.internalTransactions).toHaveLength(9)
        expect(parsed.internalTransactions[0]?.timestamp).toBeUndefined()
      }
    }
  })

  test("getLogs below the block floor regroups as an archive mismatch", async () => {
    const calls: { url: string; method: string; params: unknown }[] = []
    const deps = makeTestDeps(
      scriptedFetch(
        { eth_getLogs: { error: { code: -32000, message: "header not found" } } },
        calls,
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_getLogs", [
      { fromBlock: "0x0", toBlock: "0x9" },
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("archive")
    }
  })

  test("a two-item batch is served as one batch request", async () => {
    let fetches = 0
    const deps = makeTestDeps((async (_input: unknown, init?: { body?: unknown }) => {
      fetches += 1
      const body = JSON.parse(String(init?.body)) as { id: unknown }[]
      expect(Array.isArray(body)).toBe(true)
      return new Response(
        JSON.stringify(
          body.map((item) => ({ jsonrpc: "2.0", id: item.id, result: "0x1" })),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch)
    const adapter = adapterFor("bsc", deps)
    const outcome = await adapter.attempt(
      {
        chain: "bsc",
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
    expect(fetches).toBe(1)
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries).toHaveLength(2)
      expect(outcome.entries.every((entry) => entry.ok)).toBe(true)
    }
  })

  test("HTTP 429 is a rate limit, not provider sickness", async () => {
    const deps = makeTestDeps((async () =>
      new Response(JSON.stringify({ error: "rate_limit_exceeded", message: "Rate limit exceeded" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      })) as typeof fetch)
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(outcome.kind).toBe("rate_limited")
  })

  test("HTTP 401 is a misconfigured key, not a sick provider", async () => {
    const deps = makeTestDeps((async () =>
      new Response(JSON.stringify({ error: "invalid_api_key", message: "Invalid API key" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch)
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(outcome.kind).toBe("misconfigured")
  })
})
