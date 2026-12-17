/**
 * Tatum conformance: defaults, costs, capability/limit matchers,
 * config shape, the `trace_transaction` canonical translation, and
 * smoke calls through real pool adapters. Error strings and trace
 * fixtures are copied from the live measurement (2026-12-17, one
 * free-tier account); trace payloads are trimmed only in the fields
 * the mapping never reads (`input`, `output`, `init`, `code`).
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
} from "@kiseki/engine"
import { checkTranslation, makeTestDeps, smokeAdapter } from "@kiseki/testkit"
import { Context } from "cordis"
import { KisekiEngine } from "@kiseki/engine"
import { TATUM_COSTS } from "../src/costs.js"
import { defaults, TATUM_EXCLUDED_METHODS } from "../src/defaults.js"
import { matchTatumCapability } from "../src/errors.js"
import { Config, TatumProvider, tatumInstanceName, tatumKeyLabel, tatumSharedBucket } from "../src/index.js"
import { matchTatumLimitError, tatumLimits } from "../src/limits.js"
import { TATUM_TRANSLATIONS } from "../src/translate.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

const fixture = (kind: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/trace-${kind}.json`, import.meta.url), "utf8"),
  ) as unknown

const HASHES = {
  plainTransfer: "0xf738d68bf912b15d9e9baa397a218b10160cadea813505c16a4c0173e43aa82d",
  swap: "0xf047c4e118ceb3ce9194cc9156f353954a82ac84e7648f827816ef2f477f1903",
  creation: "0x65519328907242debf669db289f4957c658ca7e4b43e2101f400095d5606454b",
  failed: "0xb5589e418f498a3aa35613e8b72da95b23a717cfedfecc2a95716129b6e5e407",
  tokenTx: "0x0ddaf53e28855693cc8ad91b75f6195c2913105cb558d180e089458730583a06",
  contractCall: "0x085f388916af8f3d072396aa7660f8c026bc2cbdd6dea777ad3b4878da4e0d16",
  internalCreate: "0xeb65a68ea52ceb6e2c7859ca2a4be2a53a818b5acfad5c8c0e2b8cb97c285ffa",
  delegatecall: "0x891971111c905da9ed888d1dc2d9a09ed53254648256784234ecbaeb218c8022",
} as const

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
}

const translate = (kind: keyof typeof HASHES, extra: Record<string, unknown> = {}) => {
  const translation = TATUM_TRANSLATIONS[0]!
  return checkTranslation(
    translation,
    [{ transactionHash: HASHES[kind], ...extra }],
    "bsc",
    [fixture(kind === "internalCreate" ? "internal-create" : kind === "delegatecall" ? "frame-delegatecall" : kind)],
  ) as { internalTransactions: InternalTx[]; nextPage: string | null; transactionHash: string }
}

const adapterFor = (chain: "ethereum" | "bsc", deps: CoreDeps) => {
  const instance = defaults.chains[chain]![0]!
  const cfg: ProviderInstanceConfig = {
    name: tatumInstanceName(undefined, chain),
    provider: instance.provider,
    package: "@kiseki/tatum",
    url_template: instance.url_template,
    apikeys: [
      {
        token: "test-key",
        label: tatumKeyLabel(undefined, 0),
        buckets: instance.buckets,
        sharedBucket: tatumSharedBucket(undefined),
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
    costs: TATUM_COSTS,
    matchCapability: matchTatumCapability,
    limits: tatumLimits(chain),
    translations: TATUM_TRANSLATIONS,
    headers: (token) => ({ "x-api-key": token }),
  })
}

/** A fetch that captures URL + headers and answers with `body`. */
const capturingFetch = (
  body: unknown,
  seen: { url?: string; headers?: Headers; body?: unknown },
  status = 200,
): typeof fetch =>
  (async (input: unknown, init?: { headers?: ConstructorParameters<typeof Headers>[0]; body?: unknown }) => {
    seen.url = String(input)
    seen.headers = new Headers(init?.headers)
    seen.body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch

describe("Tatum defaults", () => {
  test("serves ethereum and bsc on their own hosts, key in a header", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual(["bsc", "ethereum"])
    expect(defaults.chains["bsc"]![0]!.url_template).toBe("https://bsc-mainnet.gateway.tatum.io")
    expect(defaults.chains["ethereum"]![0]!.url_template).toBe(
      "https://ethereum-mainnet.gateway.tatum.io",
    )
    for (const chain of ["ethereum", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.provider).toBe("tatum")
      expect(defaults.chains[chain]![0]!.url_template).not.toContain("{apikey}")
    }
  })

  test("method lists: txpool claimed on bsc only, ethereum spot-measured", () => {
    expect(defaults.chains["bsc"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "trace_*",
      "debug_*",
      "txpool_*",
    ])
    expect(defaults.chains["ethereum"]![0]!.methods).toEqual([
      "eth_*",
      "net_*",
      "web3_*",
      "trace_*",
      "debug_*",
    ])
  })

  test("paid gates, absent methods, and the filter lifecycle are excluded", () => {
    for (const gated of [
      "eth_call",
      "eth_createAccessList",
      "eth_simulateV1",
      "trace_call",
      "trace_callMany",
      "debug_traceCall",
    ]) {
      expect(TATUM_EXCLUDED_METHODS).toContain(gated)
    }
    for (const absent of ["eth_coinbase", "eth_mining", "eth_hashrate", "eth_subscribe", "trace_filter"]) {
      expect(TATUM_EXCLUDED_METHODS).toContain(absent)
    }
    for (const filter of [
      "eth_newFilter",
      "eth_newBlockFilter",
      "eth_newPendingTransactionFilter",
      "eth_getFilterChanges",
      "eth_getFilterLogs",
      "eth_uninstallFilter",
    ]) {
      expect(TATUM_EXCLUDED_METHODS).toContain(filter)
    }
    for (const chain of ["ethereum", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.excludedMethods).toEqual(TATUM_EXCLUDED_METHODS)
    }
  })

  test("full archive on both chains; bucket is the measured 3 requests/second", () => {
    for (const chain of ["ethereum", "bsc"] as const) {
      expect(defaults.chains[chain]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![0]!.buckets).toEqual([
        { capacity: 3, refill_per_second: 3 },
      ])
    }
  })
})

describe("Tatum costs", () => {
  test("every method costs 1 credit: the bucket counts requests, not documented credits", () => {
    // The documented credit table (trace/debug 50) prices an
    // unverified quota; pricing it against a 3-credit bucket would
    // make trace_transaction unaffordable. Pin the unit here.
    expect(lookupCost(TATUM_COSTS, "trace_transaction")).toBe(1)
    expect(lookupCost(TATUM_COSTS, "debug_traceTransaction")).toBe(1)
    expect(lookupCost(TATUM_COSTS, "eth_getLogs")).toBe(1)
    expect(lookupCost(TATUM_COSTS, "eth_getBalance")).toBe(1)
    expect(lookupCost(TATUM_COSTS, "txpool_content")).toBe(1)
  })
})

describe("Tatum config shape", () => {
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

  test("instance names and key labels carry the account", () => {
    expect(tatumInstanceName(undefined, "bsc")).toBe("tatum-bsc")
    expect(tatumInstanceName("team-a", "bsc")).toBe("tatum-team-a-bsc")
    expect(tatumKeyLabel(undefined, 0)).toBe("tatum-default-a")
    expect(tatumKeyLabel("team-a", 1)).toBe("tatum-team-a-b")
    expect(tatumSharedBucket(undefined)).toBe("default")
    expect(tatumSharedBucket("team-a")).toBe("team-a")
  })
})

describe("Tatum shared bucket per account", () => {
  test("apply puts every chain and key of one account on one bucket array", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const disposeA = TatumProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["tatum-a-1", "tatum-a-2"],
      chains: ["ethereum", "bsc"],
    })
    const disposeB = TatumProvider.apply(ctx, {
      account: "team-b",
      apikeys: ["tatum-b-1"],
      chains: ["bsc"],
    })
    const a1 = engine.buckets.peek("tatum", "tatum-a-1")
    const a2 = engine.buckets.peek("tatum", "tatum-a-2")
    const b1 = engine.buckets.peek("tatum", "tatum-b-1")
    expect(a1).toBeDefined()
    expect(a2).toBeDefined()
    expect(b1).toBeDefined()
    // Same account, different keys: one 3-credit array.
    expect(a1!.buckets).toBe(a2!.buckets)
    expect(a1!.credits(Date.now())).toEqual([3])
    // A different account is a different array.
    expect(a1!.buckets).not.toBe(b1!.buckets)
    disposeA()
    disposeB()
  })

  test("apply registers one adapter per chain; dispose unregisters them", () => {
    const ctx = new Context()
    const engine = new KisekiEngine(ctx)
    const dispose = TatumProvider.apply(ctx, {
      account: "team-a",
      apikeys: ["tatum-a-1"],
      chains: ["ethereum", "bsc"],
    })
    for (const chain of ["ethereum", "bsc"] as const) {
      const name = `tatum-team-a-${chain}`
      expect(engine.adapter(name)).toBeDefined()
      const registered = engine.registry.get(name)
      expect(registered?.provider).toBe("tatum")
      expect(registered?.chains).toEqual([chain])
      expect(registered?.apikeys[0]?.label).toBe("tatum-team-a-a")
    }
    dispose()
    expect(engine.adapter("tatum-team-a-bsc")).toBeUndefined()
    expect(engine.registry.get("tatum-team-a-bsc")).toBeUndefined()
  })

  test("apply fails on an unserved chain", () => {
    const ctx = new Context()
    new KisekiEngine(ctx)
    expect(() =>
      TatumProvider.apply(ctx, { apikeys: ["k"], chains: ["arbitrum"] }),
    ).toThrow(/chain not served in defaults: arbitrum/)
  })
})

describe("Tatum capability matcher", () => {
  test("-32601 with the not-found message is a method mismatch", () => {
    expect(matchTatumCapability(error(-32601, "Method not found: trace_filter"), false)).toBe("method")
    expect(matchTatumCapability(error(-32601, "Method not found: eth_newFilter"), false)).toBe("method")
  })

  test("-32601 with any other message regroups without poisoning the method", () => {
    expect(matchTatumCapability(error(-32601, "something else went wrong"), false)).toBe("params")
  })

  test("paid gates (-16401) and the batch gate (-16402) are method mismatches", () => {
    expect(
      matchTatumCapability(
        error(-16401, "Method 'eth_call' is available for paid plans only. Upgrade your plan."),
        false,
      ),
    ).toBe("method")
    expect(
      matchTatumCapability(error(-16402, "Batch calls are available for paid plans only"), false),
    ).toBe("method")
  })

  test("domain and limit errors stay null", () => {
    // A missing transaction is a domain answer, not a capability statement.
    expect(matchTatumCapability(error(-32001, "transaction not found"), false)).toBeNull()
    // The range limit belongs to the limit matcher.
    expect(matchTatumCapability(error(-16412, "Requested range is over limit of 10000"), false)).toBeNull()
    expect(matchTatumCapability(error(-32602, "invalid block range params"), false)).toBeNull()
    expect(matchTatumCapability(error(-32602, "Invalid params"), false)).toBeNull()
    expect(matchTatumCapability(error(-32600, "failed to unmarshal"), false)).toBeNull()
  })
})

describe("Tatum limit profile", () => {
  test("eth_getLogs limits follow the measured per-chain values", () => {
    const bsc = tatumLimits("bsc")[0]!
    expect(bsc.maxBlockRange).toBe(10001)
    expect(bsc.maxResults).toBe(20000)
    expect(bsc.logsDepth).toBe(Number.POSITIVE_INFINITY)
    const eth = tatumLimits("ethereum")[0]!
    expect(eth.maxBlockRange).toBe(1001)
    expect(eth.maxResults).toBe(30000)
    expect(() => tatumLimits("arbitrum")).toThrow(/no limit profile/)
  })

  test("range errors are block_range limits on both chains", () => {
    expect(matchTatumLimitError(error(-16412, "Requested range is over limit of 10000"))).toBe("block_range")
    expect(
      matchTatumLimitError(
        error(-32602, "query block range exceeds server limit, narrow your filter: 1000"),
      ),
    ).toBe("block_range")
  })

  test("result caps are result_count limits on both chains", () => {
    expect(
      matchTatumLimitError(
        error(-32602, "query exceeds max results 20000, retry with the range 139811600-139811635"),
      ),
    ).toBe("result_count")
    expect(
      matchTatumLimitError(error(-32602, "query returns too many logs, narrow your filter: 30000")),
    ).toBe("result_count")
  })

  test("caller errors and gates are not splittable limits", () => {
    expect(matchTatumLimitError(error(-32602, "invalid block range params"))).toBeNull()
    expect(matchTatumLimitError(error(-32602, "Invalid params"))).toBeNull()
    expect(
      matchTatumLimitError(error(-16401, "Method 'eth_call' is available for paid plans only")),
    ).toBeNull()
    expect(matchTatumLimitError(error(-32001, "transaction not found"))).toBeNull()
  })
})

describe("Tatum internal-transactions translation", () => {
  test("plain transfer, token transfer, and contract call have no internal transactions", () => {
    for (const kind of ["plainTransfer", "tokenTx", "contractCall"] as const) {
      const result = translate(kind)
      expect(result.internalTransactions).toEqual([])
      expect(result.nextPage).toBeNull()
      expect(result.transactionHash).toBe(HASHES[kind])
    }
  })

  test("a creation transaction drops its root create frame", () => {
    const result = translate("creation")
    expect(result.internalTransactions).toEqual([])
  })

  test("swap: nine internal calls, newest-first, 1-based indexes", () => {
    const result = translate("swap")
    expect(result.internalTransactions).toHaveLength(9)
    // Newest-first: indexes descend 9..1.
    expect(result.internalTransactions.map((item) => item.index)).toEqual([
      9, 8, 7, 6, 5, 4, 3, 2, 1,
    ])
    const first = result.internalTransactions.find((item) => item.index === 1)!
    expect(first.from).toBe("0x10ed43c718714eb63d5aa57b78b54704e256024e")
    expect(first.to).toBe("0x55d398326f99059ff775485246999027b3197955")
    expect(first.type).toBe("call")
    expect(first.gasLimit).toBe("0x1df9b")
    expect(first.success).toBe(true)
    expect(first.error).toBeNull()
    expect(first.value).toEqual({ value: "0", valueRaw: "0x0" })
    expect(result.internalTransactions.every((item) => item.createdContract === null)).toBe(true)
  })

  test("failed: reverted frames match the explorer's success/error exactly", () => {
    const result = translate("failed")
    expect(result.internalTransactions).toHaveLength(6)
    // The fixture's Parity traces carry "Reverted" on three frames;
    // canonical success/error match the explorer translation, which
    // reports success:true and error:null even for reverted frames,
    // so frame errors are intentionally not surfaced.
    for (const item of result.internalTransactions) {
      expect(item.success).toBe(true)
      expect(item.error).toBeNull()
    }
    // The reverted frames are still the ones whose trace errored:
    // indexes 3, 4, and 5 in depth-first order.
    const reverted = result.internalTransactions.filter((item) =>
      [3, 4, 5].includes(item.index),
    )
    expect(reverted).toHaveLength(3)
    expect(reverted.every((item) => item.success && item.error === null)).toBe(true)
  })

  test("internal create: create2 frame carries the created contract", () => {
    const result = translate("internalCreate", { pageSize: 50 })
    expect(result.internalTransactions).toHaveLength(50)
    expect(result.nextPage).toBe("tatum-internal-by-transaction:50")
    const page2 = translate("internalCreate", { nextPage: result.nextPage })
    expect(page2.internalTransactions).toHaveLength(30)
    expect(page2.nextPage).toBeNull()
    const all = [...result.internalTransactions, ...page2.internalTransactions]
    const create = all.find((item) => item.type === "create2")!
    expect(create.to).toBeNull()
    expect(create.createdContract).toBe("0xf567b29c90163555356b64cdc7ab3fef5f92ffff")
    expect(create.success).toBe(true)
    // 80 kept frames: 81 traces minus the root; Parity carries no
    // precompile frames to drop.
    expect(new Set(all.map((item) => item.index)).size).toBe(80)
  })

  test("delegatecall fixture: 95 kept frames across two pages", () => {
    const page1 = translate("delegatecall")
    const page2 = translate("delegatecall", { nextPage: page1.nextPage })
    const all = [...page1.internalTransactions, ...page2.internalTransactions]
    expect(all).toHaveLength(95)
    expect(all.some((item) => item.type === "delegatecall")).toBe(true)
  })

  test("a smaller pageSize slices the sorted list", () => {
    const result = translate("swap", { pageSize: 4 })
    expect(result.internalTransactions.map((item) => item.index)).toEqual([9, 8, 7, 6])
    expect(result.nextPage).toBe("tatum-internal-by-transaction:4")
    const page2 = translate("swap", { pageSize: 4, nextPage: result.nextPage })
    expect(page2.internalTransactions.map((item) => item.index)).toEqual([5, 4, 3, 2])
    const page3 = translate("swap", { pageSize: 4, nextPage: page2.nextPage })
    expect(page3.internalTransactions.map((item) => item.index)).toEqual([1])
    expect(page3.nextPage).toBeNull()
  })

  test("pageSize above 50 is invalid params; a foreign cursor regroups", () => {
    const translation = TATUM_TRANSLATIONS[0]!
    expect(
      translation.buildRpcPlan!([{ transactionHash: HASHES.swap, pageSize: 51 }], "bsc"),
    ).toBeUndefined()
    expect(
      translation.buildRpcPlan!(
        [{ transactionHash: HASHES.swap, nextPage: "nodeflare-internal-by-transaction:4" }],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage" })
    expect(
      translation.buildRpcPlan!([{ transactionHash: "0x1234" }], "bsc"),
    ).toBeUndefined()
  })

  test("a missing transaction raises the canonical not-found error", () => {
    const translation = TATUM_TRANSLATIONS[0]!
    expect(() =>
      translation.mapResponse([null], [{ transactionHash: HASHES.swap }], "bsc"),
    ).toThrowError(expect.objectContaining({ name: "CanonicalDomainError" }))
    try {
      translation.mapResponse([null], [{ transactionHash: HASHES.swap }], "bsc")
    } catch (thrown) {
      const domain = thrown as { error: JsonRpcError }
      expect(domain.error.code).toBe(-32603)
      expect(domain.error.message).toBe("Not found")
      expect(domain.error.data).toEqual({ message: "Not found" })
    }
  })
})

describe("Tatum smoke through real adapters", () => {
  test("eth_blockNumber posts to the BSC host with the key in the x-api-key header", async () => {
    const seen: { url?: string; headers?: Headers; body?: unknown } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: "0x855c2c1" }, seen),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(seen.url).toBe("https://bsc-mainnet.gateway.tatum.io")
    expect(seen.headers?.get("x-api-key")).toBe("test-key")
    expect(outcome.kind).toBe("success")
  })

  test("kiseki_getInternalTransactionsByTransaction runs trace_transaction and maps the result", async () => {
    const seen: { url?: string; headers?: Headers; body?: unknown } = {}
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: fixture("swap") }, seen),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(
      adapter,
      "bsc",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: HASHES.swap }],
    )
    expect((seen.body as { method: string }).method).toBe("trace_transaction")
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
      }
    }
  })

  test("a missing transaction answers the canonical not-found domain error", async () => {
    const deps = makeTestDeps(
      capturingFetch({ jsonrpc: "2.0", id: 1, result: null }, {}),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(
      adapter,
      "bsc",
      "kiseki_getInternalTransactionsByTransaction",
      [{ transactionHash: HASHES.swap }],
    )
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

  test("a two-item client batch fails over on the -16402 batch gate", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -16402, message: "Batch calls are available for paid plans only" },
        },
        {},
      ),
    )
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
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(2)
      expect(outcome.items.every((item) => item.cap === "method")).toBe(true)
      expect(outcome.items[0]?.providerError.code).toBe(-16402)
    }
  })

  test("a paid-gated method regroups as a method mismatch", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -16401,
            message: "Method 'eth_call' is available for paid plans only. Upgrade your plan.",
          },
        },
        {},
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_call", [
      { to: "0x55d398326f99059ff775485246999027b3197955", data: "0x" },
      "latest",
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("method")
    }
  })

  test("HTTP 401 is a misconfigured key, not a sick provider", async () => {
    const deps = makeTestDeps(
      capturingFetch(
        { statusCode: 401, message: "Authentication required. Make sure your requests are authenticated with a Tatum API key." },
        {},
        401,
      ),
    )
    const adapter = adapterFor("bsc", deps)
    const outcome = await smokeAdapter(adapter, "bsc", "eth_blockNumber")
    expect(outcome.kind).toBe("misconfigured")
  })
})
