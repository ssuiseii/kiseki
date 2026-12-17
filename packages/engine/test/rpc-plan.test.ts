/**
 * Multi-step JSON-RPC translation plans (`buildRpcPlan`): sequential
 * single-object POSTs inside one key attempt, mirroring the HTTP step
 * plans. A step's domain error or capability mismatch ends the item; a
 * key-level signal aborts the attempt and the next key restarts from
 * step 1. Also covers the batch-level `id: null` error envelope: a
 * gateway that rejects a whole batch with one error object has
 * answered every item, so each item is classified through the
 * capability table instead of the response reading as a broken body.
 */

import { describe, expect, test } from "vitest"
import {
  CanonicalDomainError,
  createPoolAdapter,
  type CoreDeps,
  type Group,
  type MethodTranslation,
  type ProviderAdapter,
  type ProviderInstanceConfig,
} from "../src/index.js"
import { makeTestDeps } from "@kiseki/testkit"

const HASH = "0xf047c4e118ceb3ce9194cc9156f353954a82ac84e7648f827816ef2f477f1903"
const PARAMS = [{ transactionHash: HASH }]

/**
 * A two-step plan: fetch the transaction, then trace it with the block
 * number the first step returned. `mapResponse` records the results it
 * received so tests can assert on the step-order array.
 */
const planTranslation = (
  seen: { results?: unknown; step2Params?: unknown },
): MethodTranslation => ({
  canonical: "kiseki_getInternalTransactionsByTransaction",
  upstream: "debug_traceTransaction",
  buildRpcPlan: (params) => {
    const parsed = params[0] as { transactionHash?: string } | undefined
    if (parsed?.transactionHash === undefined) return undefined
    return [
      { method: "eth_getTransactionByHash", params: [parsed.transactionHash] },
      (previous) => {
        const tx = previous[0] as { blockNumber?: string } | null
        if (tx === null || tx.blockNumber === undefined) return { done: true }
        return {
          method: "debug_traceTransaction",
          params: [parsed.transactionHash, { tracer: "callTracer", block: tx.blockNumber }],
        }
      },
    ]
  },
  mapResponse: (result, _params, chain) => {
    seen.results = result
    const results = result as unknown[]
    if (results[0] === null) {
      throw new CanonicalDomainError({
        code: -32603,
        message: "Not found",
        data: { message: "Not found" },
      })
    }
    return { chain, transactionHash: HASH, internalTransactions: [], nextPage: null }
  },
})

type StepAnswer =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | { httpStatus: number; body: unknown }

/**
 * A fetch that routes by (token, method): `answers` maps
 * `"<token>:<method>"` (or `"<method>"` for every token) to the answer.
 * Records every call as `"<token>:<method>"` in order.
 */
const planFetch = (
  answers: Record<string, StepAnswer>,
  calls: string[],
  bodies: unknown[] = [],
): typeof fetch =>
  (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input)
    const token = url.split("/").pop() ?? ""
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown; id: unknown }
    calls.push(`${token}:${body.method}`)
    bodies.push(body)
    const answer = answers[`${token}:${body.method}`] ?? answers[body.method]
    if (answer === undefined) throw new Error(`no fake answer for ${token}:${body.method}`)
    if ("httpStatus" in answer) {
      return new Response(JSON.stringify(answer.body), {
        status: answer.httpStatus,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch

const adapterFor = (
  deps: CoreDeps,
  translation: MethodTranslation,
  options: {
    tokens?: string[]
    capacity?: number
    costs?: Record<string, number>
    matchCapability?: (error: { code: number; message: string }) => "method" | "archive" | "params" | null
  } = {},
): ProviderAdapter => {
  const tokens = options.tokens ?? ["key-a"]
  const cfg: ProviderInstanceConfig = {
    name: "plan-test-ethereum",
    provider: "plan-test",
    package: "@kiseki/plan-test",
    url_template: "https://rpc.example.test/{apikey}",
    apikeys: tokens.map((token, index) => ({
      token,
      label: `plan-test-${String.fromCharCode(97 + index)}`,
      buckets: [{ capacity: options.capacity ?? 100, refill_per_second: options.capacity ?? 100 }],
    })),
    methods: ["eth_*", "debug_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  }
  return createPoolAdapter(cfg, deps, {
    translations: [translation],
    // Deterministic key order: the weighted pick always lands on the
    // first ready key, so failover tests see key-a before key-b.
    random: () => 0,
    ...(options.costs === undefined ? {} : { costs: options.costs }),
    ...(options.matchCapability === undefined
      ? {}
      : { matchCapability: options.matchCapability }),
  })
}

const attempt = (adapter: ProviderAdapter, items: Group["items"]) =>
  adapter.attempt(
    {
      chain: "ethereum",
      items,
      needsArchive: false,
      idempotency: "READ",
      timeoutMs: 10_000,
    },
    { attempt: 0, logger: { debug() {}, info() {}, warn() {}, error() {} }, now: () => 0 },
  )

const canonicalItem = {
  originalIndex: 0,
  id: 1,
  method: "kiseki_getInternalTransactionsByTransaction",
  params: PARAMS,
  historical: false,
}

describe("RPC translation plans", () => {
  test("two steps run in order; the second is built from the first result", async () => {
    const seen: { results?: unknown } = {}
    const calls: string[] = []
    const bodies: unknown[] = []
    const deps = makeTestDeps(
      planFetch(
        {
          eth_getTransactionByHash: { result: { blockNumber: "0x10", transactionIndex: "0x2" } },
          debug_traceTransaction: { result: { type: "CALL", from: "0x0000000000000000000000000000000000000000" } },
        },
        calls,
        bodies,
      ),
    )
    const adapter = adapterFor(deps, planTranslation(seen))
    const outcome = await attempt(adapter, [canonicalItem])
    expect(outcome.kind).toBe("success")
    expect(calls).toEqual(["key-a:eth_getTransactionByHash", "key-a:debug_traceTransaction"])
    // The second step carried the block number the first step returned.
    expect((bodies[1] as { params: unknown }).params).toEqual([
      HASH,
      { tracer: "callTracer", block: "0x10" },
    ])
    // mapResponse received the step results as an array in step order.
    expect(seen.results).toEqual([
      { blockNumber: "0x10", transactionIndex: "0x2" },
      { type: "CALL", from: "0x0000000000000000000000000000000000000000" },
    ])
    if (outcome.kind === "success") {
      expect(outcome.entries[0]?.ok).toBe(true)
      if (outcome.entries[0]?.ok) {
        expect(outcome.entries[0].result).toEqual({
          chain: "ethereum",
          transactionHash: HASH,
          internalTransactions: [],
          nextPage: null,
        })
      }
    }
  })

  test("a one-step plan still hands mapResponse an array", async () => {
    const seen: { results?: unknown } = {}
    const translation: MethodTranslation = {
      canonical: "kiseki_getInternalTransactionsByTransaction",
      upstream: "trace_transaction",
      buildRpcPlan: () => ({ method: "trace_transaction", params: [HASH] }),
      mapResponse: (result, _params, chain) => {
        seen.results = result
        return { chain, transactionHash: HASH, internalTransactions: [], nextPage: null }
      },
    }
    const deps = makeTestDeps(planFetch({ trace_transaction: { result: [] } }, []))
    const adapter = adapterFor(deps, translation)
    const outcome = await attempt(adapter, [canonicalItem])
    expect(outcome.kind).toBe("success")
    // The step result is itself an array; the plan array wraps it.
    expect(seen.results).toEqual([[]])
  })

  test("a step domain error ends the item with the upstream error verbatim", async () => {
    const calls: string[] = []
    const deps = makeTestDeps(
      planFetch(
        {
          eth_getTransactionByHash: { result: { blockNumber: "0x10" } },
          debug_traceTransaction: {
            error: { code: -32602, message: "invalid block range params" },
          },
        },
        calls,
      ),
    )
    const adapter = adapterFor(deps, planTranslation({}))
    const outcome = await attempt(adapter, [canonicalItem])
    expect(calls).toHaveLength(2)
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) {
        expect(entry.error.code).toBe(-32602)
        expect(entry.error.message).toBe("invalid block range params")
        expect(entry.final).toBe(true)
      }
    }
  })

  test("a step capability mismatch regroups the item", async () => {
    const deps = makeTestDeps(
      planFetch(
        {
          eth_getTransactionByHash: {
            error: { code: -32601, message: "Method not found: eth_getTransactionByHash" },
          },
        },
        [],
      ),
    )
    const adapter = adapterFor(deps, planTranslation({}))
    const outcome = await attempt(adapter, [canonicalItem])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(1)
      expect(outcome.items[0]?.cap).toBe("method")
      expect(outcome.items[0]?.method).toBe("kiseki_getInternalTransactionsByTransaction")
    }
  })

  test("a 429 on step 2 aborts the attempt; the next key restarts from step 1", async () => {
    const calls: string[] = []
    const deps = makeTestDeps(
      planFetch(
        {
          eth_getTransactionByHash: { result: { blockNumber: "0x10" } },
          "key-a:debug_traceTransaction": {
            httpStatus: 429,
            body: { statusCode: 429, message: "You have exceeded your limit" },
          },
          "key-b:debug_traceTransaction": { result: { type: "CALL" } },
        },
        calls,
      ),
    )
    const adapter = adapterFor(deps, planTranslation({}), { tokens: ["key-a", "key-b"] })
    const outcome = await attempt(adapter, [canonicalItem])
    expect(outcome.kind).toBe("success")
    expect(calls).toEqual([
      "key-a:eth_getTransactionByHash",
      "key-a:debug_traceTransaction",
      "key-b:eth_getTransactionByHash",
      "key-b:debug_traceTransaction",
    ])
  })

  test("{ done: true } ends the plan early with the results so far", async () => {
    const seen: { results?: unknown } = {}
    const calls: string[] = []
    const deps = makeTestDeps(
      planFetch({ eth_getTransactionByHash: { result: null } }, calls),
    )
    const adapter = adapterFor(deps, planTranslation(seen))
    const outcome = await attempt(adapter, [canonicalItem])
    // The trace step was never sent; mapResponse saw only the tx result
    // and raised its not-found domain error.
    expect(calls).toEqual(["key-a:eth_getTransactionByHash"])
    expect(seen.results).toEqual([null])
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) {
        expect(entry.error.code).toBe(-32603)
        expect(entry.error.message).toBe("Not found")
      }
    }
  })

  test("{ unservable } regroups without any fetch", async () => {
    const translation: MethodTranslation = {
      canonical: "kiseki_getInternalTransactionsByTransaction",
      upstream: "debug_traceTransaction",
      buildRpcPlan: () => ({ unservable: "nextPage" }),
      mapResponse: () => {
        throw new Error("mapResponse must not run")
      },
    }
    const calls: string[] = []
    const deps = makeTestDeps(planFetch({}, calls))
    const adapter = adapterFor(deps, translation)
    const outcome = await attempt(adapter, [canonicalItem])
    expect(calls).toEqual([])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("params")
    }
  })

  test("invalid params from the builder are a final domain error, no fetch", async () => {
    const calls: string[] = []
    const deps = makeTestDeps(planFetch({}, calls))
    const adapter = adapterFor(deps, planTranslation({}))
    const outcome = await attempt(adapter, [{ ...canonicalItem, params: [{}] }])
    expect(calls).toEqual([])
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]!
      expect(entry.ok).toBe(false)
      if (!entry.ok) expect(entry.error.code).toBe(-32602)
    }
  })

  test("the charge counts every step; eligibility is the priciest single step", async () => {
    const answers = {
      eth_getTransactionByHash: { result: { blockNumber: "0x10" } },
      debug_traceTransaction: { result: { type: "CALL" } },
    }
    // Capacity 3, frozen clock: one two-step plan (charge 2) leaves 1
    // credit; the second plan still runs (eligibility is the priciest
    // step, 1) and goes into debt; the third finds no ready key.
    const deps = makeTestDeps(planFetch(answers, []))
    const adapter = adapterFor(deps, planTranslation({}), { capacity: 3 })
    expect((await attempt(adapter, [canonicalItem])).kind).toBe("success")
    expect((await attempt(adapter, [canonicalItem])).kind).toBe("success")
    expect((await attempt(adapter, [canonicalItem])).kind).toBe("rate_limited")
  })

  test("a plan step is priced under its own method name", async () => {
    const answers = {
      eth_getTransactionByHash: { result: { blockNumber: "0x10" } },
      debug_traceTransaction: { result: { type: "CALL" } },
    }
    // debug_traceTransaction costs 5, the tx lookup 1: one plan charges
    // 6 of a 10-credit bucket, so a second plan (eligibility 5) is not
    // affordable and the attempt is rate-limited.
    const deps = makeTestDeps(planFetch(answers, []))
    const adapter = adapterFor(deps, planTranslation({}), {
      capacity: 10,
      costs: { eth_getTransactionByHash: 1, debug_traceTransaction: 5 },
    })
    expect((await attempt(adapter, [canonicalItem])).kind).toBe("success")
    expect((await attempt(adapter, [canonicalItem])).kind).toBe("rate_limited")
  })
})

describe("batch-level id-null error envelopes", () => {
  const batchItems = [
    { originalIndex: 0, id: 1, method: "eth_blockNumber", params: [], historical: false },
    { originalIndex: 1, id: 2, method: "eth_chainId", params: [], historical: false },
  ]

  const batchAdapter = (
    deps: CoreDeps,
    matchCapability?: (error: { code: number; message: string }) => "method" | null,
  ) => {
    const cfg: ProviderInstanceConfig = {
      name: "batch-test-ethereum",
      provider: "batch-test",
      package: "@kiseki/batch-test",
      url_template: "https://rpc.example.test/{apikey}",
      apikeys: [
        {
          token: "key-a",
          label: "batch-test-a",
          buckets: [{ capacity: 100, refill_per_second: 100 }],
        },
      ],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    return createPoolAdapter(cfg, deps, {
      ...(matchCapability === undefined ? {} : { matchCapability }),
    })
  }

  const batchErrorFetch = (code: number, message: string): typeof fetch =>
    (async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch

  test("a proven capability error regroups every item in the batch", async () => {
    const deps = makeTestDeps(
      batchErrorFetch(-16402, "Batch calls are available for paid plans only"),
    )
    const adapter = batchAdapter(deps, (error) => (error.code === -16402 ? "method" : null))
    const outcome = await attempt(adapter, batchItems)
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(2)
      expect(outcome.items.map((item) => item.method)).toEqual([
        "eth_blockNumber",
        "eth_chainId",
      ])
      expect(outcome.items.every((item) => item.cap === "method")).toBe(true)
      expect(outcome.items[0]?.providerError.code).toBe(-16402)
    }
  })

  test("an unproven batch error is a domain error per item, not provider sickness", async () => {
    const deps = makeTestDeps(batchErrorFetch(-32600, "Invalid Request"))
    const adapter = batchAdapter(deps)
    const outcome = await attempt(adapter, batchItems)
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind === "domain_error") {
      expect(outcome.entries).toHaveLength(2)
      expect(outcome.entries.every((entry) => !entry.ok)).toBe(true)
    }
  })

  test("a normal batch response is unaffected", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify([
          { jsonrpc: "2.0", id: 1, result: "0x10" },
          { jsonrpc: "2.0", id: 2, result: "0x1" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch
    const adapter = batchAdapter(makeTestDeps(fetchImpl))
    const outcome = await attempt(adapter, batchItems)
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries.map((entry) => (entry.ok ? entry.result : null))).toEqual([
        "0x10",
        "0x1",
      ])
    }
  })
})

describe("per-item rate limits and placeholder-id batch errors", () => {
  const batchItems = [
    { originalIndex: 0, id: 1, method: "eth_blockNumber", params: [], historical: false },
    { originalIndex: 1, id: 2, method: "eth_chainId", params: [], historical: false },
  ]

  const rateAdapter = (deps: CoreDeps) => {
    const cfg: ProviderInstanceConfig = {
      name: "rate-test-ethereum",
      provider: "rate-test",
      package: "@kiseki/rate-test",
      url_template: "https://rpc.example.test/{apikey}",
      apikeys: [
        {
          token: "test-key",
          label: "rate-test-a",
          buckets: [{ capacity: 100, refill_per_second: 100 }],
        },
      ],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    return createPoolAdapter(cfg, deps, {
      matchRateLimit: (error) =>
        error.code === -32005 && /too many requests/i.test(error.message),
      matchCapability: (error) =>
        error.code === -32005 && /batch size exceeds/i.test(error.message)
          ? "params"
          : null,
    })
  }

  const bodyFetch = (body: unknown, status = 200): typeof fetch =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as typeof fetch

  test("a bare rate-limit object regroups its item and keeps the answered sibling", async () => {
    const deps = makeTestDeps(
      bodyFetch([
        { jsonrpc: "2.0", id: 1, result: "0x10" },
        { code: -32005, message: "Too Many Requests", data: { see: "https://example.test" } },
      ]),
    )
    const outcome = await attempt(rateAdapter(deps), batchItems)
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries).toHaveLength(1)
      expect(outcome.entries[0]?.ok).toBe(true)
      expect(outcome.unsupportedItems).toHaveLength(1)
      expect(outcome.unsupportedItems?.[0]?.originalIndex).toBe(1)
      expect(outcome.unsupportedItems?.[0]?.cap).toBe("params")
      expect(outcome.unsupportedItems?.[0]?.providerError.code).toBe(-32005)
    }
    // The key was parked on the limit signal: its bucket drained.
    const state = deps.bucketRegistry.peek("rate-test", "test-key")
    expect(state).toBeDefined()
    expect(state!.credits(0)[0]).toBeLessThan(100)
  })

  test("without a rate-limit hook the bare object is not silently dropped", async () => {
    const deps = makeTestDeps(
      bodyFetch([
        { jsonrpc: "2.0", id: 1, result: "0x10" },
        { code: -32005, message: "Too Many Requests" },
      ]),
    )
    const cfg: ProviderInstanceConfig = {
      name: "rate-test-ethereum",
      provider: "rate-test",
      package: "@kiseki/rate-test",
      url_template: "https://rpc.example.test/{apikey}",
      apikeys: [
        {
          token: "test-key",
          label: "rate-test-a",
          buckets: [{ capacity: 100, refill_per_second: 100 }],
        },
      ],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    const outcome = await attempt(createPoolAdapter(cfg, deps), batchItems)
    // The bare error is attributed to the unanswered item and
    // surfaces as that item's domain error, not a broken body.
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      const failed = outcome.entries.find((entry) => !entry.ok)
      expect(failed?.originalIndex).toBe(1)
      if (failed !== undefined && !failed.ok) {
        expect(failed.error.code).toBe(-32005)
      }
    }
  })

  test("placeholder id 0 batch-size errors regroup every item", async () => {
    const placeholder = {
      jsonrpc: "",
      id: 0,
      error: {
        code: -32005,
        message: "batch size exceeds the per method rate limit. batch size: 501 limit: 500",
      },
    }
    const deps = makeTestDeps(bodyFetch([placeholder, placeholder]))
    const outcome = await attempt(rateAdapter(deps), batchItems)
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(2)
      expect(outcome.items.every((item) => item.cap === "params")).toBe(true)
    }
  })

  test("a result envelope with an unmatchable id stays unmatched", async () => {
    const deps = makeTestDeps(
      bodyFetch([
        { jsonrpc: "2.0", id: 99, result: "0x10" },
        { jsonrpc: "2.0", id: 98, result: "0x1" },
      ]),
    )
    const outcome = await attempt(rateAdapter(deps), batchItems)
    // Results are never attributed positionally: the body reads as
    // broken and the attempt retries as provider sickness.
    expect(outcome.kind).toBe("sick")
  })

  test("a rate-limited outcome prices the group's cost in its retry moment", async () => {
    // Bucket 2,000 credits at 500/s, group cost 255: after a 429
    // drains the bucket, the next attempt cannot afford the group
    // for 510ms. The retry moment must say so — a cost-floor-1
    // reading would already be in the past and a caller trusting
    // it would fail fast instead of waiting for the refill.
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(
        JSON.stringify({ code: -32005, message: "Too Many Requests" }),
        { status: 429, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch
    const deps = makeTestDeps(fetchImpl)
    const cfg: ProviderInstanceConfig = {
      name: "rate-test-ethereum",
      provider: "rate-test",
      package: "@kiseki/rate-test",
      url_template: "https://rpc.example.test/{apikey}",
      apikeys: [
        {
          token: "test-key",
          label: "rate-test-a",
          buckets: [{ capacity: 2000, refill_per_second: 500 }],
        },
      ],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    const adapter = createPoolAdapter(cfg, deps, { costs: { eth_getLogs: 255 } })
    const items = [
      { originalIndex: 0, id: 1, method: "eth_getLogs", params: [], historical: false },
    ]
    const first = await attempt(adapter, items)
    expect(first.kind).toBe("rate_limited")
    const second = await attempt(adapter, items)
    expect(second.kind).toBe("rate_limited")
    if (second.kind === "rate_limited") {
      expect(second.retryAtMs).toBeGreaterThanOrEqual(500)
    }
    // The second attempt never reached the upstream: the bucket
    // could not afford the group, so no call was spent learning it.
    expect(calls).toBe(1)
  })

  test("a JSON-RPC error over HTTP 413 is classified per item, not as sickness", async () => {
    const deps = makeTestDeps(
      bodyFetch(
        {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32614, message: "eth_getProof is limited to a 10,000 range" },
        },
        413,
      ),
    )
    const cfg: ProviderInstanceConfig = {
      name: "rate-test-ethereum",
      provider: "rate-test",
      package: "@kiseki/rate-test",
      url_template: "https://rpc.example.test/{apikey}",
      apikeys: [
        {
          token: "test-key",
          label: "rate-test-a",
          buckets: [{ capacity: 100, refill_per_second: 100 }],
        },
      ],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    const adapter = createPoolAdapter(cfg, deps, {
      matchCapability: (error) => (error.code === -32614 ? "params" : null),
    })
    const outcome = await attempt(adapter, [batchItems[0]!])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items[0]?.cap).toBe("params")
      expect(outcome.items[0]?.providerError.code).toBe(-32614)
    }
  })
})
