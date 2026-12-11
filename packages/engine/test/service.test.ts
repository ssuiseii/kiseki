import { describe, expect, test } from "vitest"
import { Context } from "cordis"
import {
  KisekiEngine,
  createPoolAdapter,
  silentLogger,
  type ProviderAdapter,
  type ProviderOutcome,
} from "../src/index.js"
import { fakeJsonRpcFetch, makeTestDeps, smokeAdapter } from "@kiseki/testkit"

const ctx = { attempt: 0, logger: silentLogger, now: () => 0 }
const group = {
  chain: "ethereum",
  items: [{ originalIndex: 0, id: 1, method: "eth_getLogs", params: [], historical: false }],
  needsArchive: false,
  idempotency: "READ" as const,
  timeoutMs: 1000,
}

function fakeAdapter(
  name: string,
  outcome: ProviderOutcome,
): { adapter: ProviderAdapter; attempts: () => number } {
  let calls = 0
  const adapter: ProviderAdapter = {
    name,
    provider: "fake",
    capability: () => ({
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }),
    limits: () => [],
    weight: () => 1,
    earliestReadyAt: () => 0,
    misconfigured: () => undefined,
    attempt: async () => {
      calls += 1
      return outcome
    },
  }
  return { adapter, attempts: () => calls }
}

function makeEngine(): KisekiEngine {
  return new KisekiEngine(new Context())
}

describe("KisekiEngine.registerAdapter records runtime capability notes", () => {
  test("an unsupported outcome records a method note", async () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "eth_getLogs",
          cap: "method",
          providerError: { code: -32601, message: "Method not found" },
        },
      ],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    await engine.adapter("fake-ethereum")!.attempt(group, ctx)
    expect(engine.notes.hasMethodNote("fake-ethereum", "eth_getLogs")).toBe(true)
    expect(engine.notes.methodsFor("fake-ethereum")).toEqual(["eth_getLogs"])
  })

  test("unsupported items carried on a success record an archive note", async () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "success",
      entries: [{ originalIndex: 0, ok: true, result: "0x1" }],
      unsupportedItems: [
        {
          originalIndex: 0,
          method: "eth_call",
          cap: "archive",
          providerError: { code: -32000, message: "missing trie node" },
        },
      ],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    await engine.adapter("fake-ethereum")!.attempt(
      {
        ...group,
        items: [{ originalIndex: 0, id: 1, method: "eth_call", params: [], historical: true }],
      },
      ctx,
    )
    expect(engine.notes.isArchiveDisabled("fake-ethereum")).toBe(true)
  })

  test("a params regroup records no note", async () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "eth_getLogs",
          cap: "params",
          providerError: { code: -32602, message: "filter not representable" },
        },
      ],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    await engine.adapter("fake-ethereum")!.attempt(group, ctx)
    expect(engine.notes.hasMethodNote("fake-ethereum", "eth_getLogs")).toBe(false)
    expect(engine.notes.isArchiveDisabled("fake-ethereum")).toBe(false)
  })

  test("transient outcomes record no note", async () => {
    const outcomes: ProviderOutcome[] = [
      { kind: "rate_limited", retryAtMs: 60_000 },
      { kind: "sick", retryAtMs: 60_000 },
      { kind: "misconfigured", status: 403 },
      {
        kind: "domain_error",
        entries: [
          { originalIndex: 0, ok: false, error: { code: -32602, message: "invalid params" }, final: true },
        ],
      },
      { kind: "ambiguous" },
    ]
    for (const outcome of outcomes) {
      const { adapter } = fakeAdapter("fake-ethereum", outcome)
      const attemptEngine = makeEngine()
      attemptEngine.registerAdapter("fake-ethereum", adapter)
      await attemptEngine.adapter("fake-ethereum")!.attempt(group, ctx)
      expect(attemptEngine.notes.methodsFor("fake-ethereum")).toEqual([])
      expect(attemptEngine.notes.isArchiveDisabled("fake-ethereum")).toBe(false)
    }
  })

  test("the wrapper delegates every read to the registered adapter", async () => {
    const engine = makeEngine()
    const { adapter, attempts } = fakeAdapter("fake-ethereum", {
      kind: "success",
      entries: [{ originalIndex: 0, ok: true, result: "0x1" }],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    const wrapped = engine.adapter("fake-ethereum")!
    expect(wrapped.name).toBe("fake-ethereum")
    expect(wrapped.capability().methods).toEqual(["eth_*"])
    expect(wrapped.weight()).toBe(1)
    expect(wrapped.earliestReadyAt()).toBe(0)
    expect(wrapped.misconfigured()).toBeUndefined()
    expect(wrapped.limits()).toEqual([])
    const outcome = await wrapped.attempt(group, ctx)
    expect(outcome.kind).toBe("success")
    expect(attempts()).toBe(1)
  })

  test("registering the same instance twice fails", () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "success",
      entries: [{ originalIndex: 0, ok: true, result: "0x1" }],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    expect(() => engine.registerAdapter("fake-ethereum", adapter)).toThrow(
      /adapter already registered/,
    )
  })

  test("unregistering clears the instance notes but keeps nothing else behind", async () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "eth_getLogs",
          cap: "method",
          providerError: { code: -32601, message: "Method not found" },
        },
      ],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    await engine.adapter("fake-ethereum")!.attempt(group, ctx)
    expect(engine.notes.hasMethodNote("fake-ethereum", "eth_getLogs")).toBe(true)
    expect(engine.unregisterAdapter("fake-ethereum")).toBe(true)
    expect(engine.notes.hasMethodNote("fake-ethereum", "eth_getLogs")).toBe(false)
    expect(engine.adapter("fake-ethereum")).toBeUndefined()
    expect(engine.unregisterAdapter("fake-ethereum")).toBe(false)
  })

  test("re-registering after unregister starts with a clean note slate", async () => {
    const engine = makeEngine()
    const { adapter } = fakeAdapter("fake-ethereum", {
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "eth_getLogs",
          cap: "method",
          providerError: { code: -32601, message: "Method not found" },
        },
      ],
    })
    engine.registerAdapter("fake-ethereum", adapter)
    await engine.adapter("fake-ethereum")!.attempt(group, ctx)
    engine.unregisterAdapter("fake-ethereum")
    engine.registerAdapter("fake-ethereum", adapter)
    expect(engine.notes.hasMethodNote("fake-ethereum", "eth_getLogs")).toBe(false)
  })
})

describe("the pool observer seam stays intact beside engine notes", () => {
  test("a pool adapter still reports attempts and latency through the observer", async () => {
    const seenAttempts: { upstream: string; label: string; outcome: string }[] = []
    const seenLatency: { upstream: string; latencyMs: number }[] = []
    const deps = {
      ...makeTestDeps(fakeJsonRpcFetch("eth_blockNumber", "0x1")),
      poolObserver: {
        onKeyAttempt: (upstream: string, label: string, outcome: string) => {
          seenAttempts.push({ upstream, label, outcome })
        },
        onLatency: (upstream: string, latencyMs: number) => {
          seenLatency.push({ upstream, latencyMs })
        },
      },
    }
    const adapter = createPoolAdapter(
      {
        name: "test-instance",
        provider: "test",
        package: "@kiseki/test",
        url_template: "https://example.invalid/{apikey}",
        apikeys: [{ token: "test-key", label: "key-a", buckets: [{ capacity: 15, refill_per_second: 15 }] }],
        methods: ["eth_*"],
        logsDepth: Number.POSITIVE_INFINITY,
        stateDepth: Number.POSITIVE_INFINITY,
      },
      deps,
    )
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("success")
    expect(seenAttempts).toEqual([{ upstream: "test-instance", label: "key-a", outcome: "success" }])
    expect(seenLatency).toHaveLength(1)
    expect(seenLatency[0]?.upstream).toBe("test-instance")
    expect(typeof seenLatency[0]?.latencyMs).toBe("number")
  })

  test("a provider-supplied observer wins over the process-wide one", async () => {
    const processWide: string[] = []
    const providerWide: string[] = []
    const deps = {
      ...makeTestDeps(fakeJsonRpcFetch("eth_blockNumber", "0x1")),
      poolObserver: {
        onKeyAttempt: () => {
          processWide.push("called")
        },
      },
    }
    const adapter = createPoolAdapter(
      {
        name: "test-instance",
        provider: "test",
        package: "@kiseki/test",
        url_template: "https://example.invalid/{apikey}",
        apikeys: [{ token: "test-key", label: "key-a", buckets: [{ capacity: 15, refill_per_second: 15 }] }],
        methods: ["eth_*"],
        logsDepth: Number.POSITIVE_INFINITY,
        stateDepth: Number.POSITIVE_INFINITY,
      },
      deps,
      {
        observer: {
          onKeyAttempt: () => {
            providerWide.push("called")
          },
        },
      },
    )
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_blockNumber")
    expect(outcome.kind).toBe("success")
    expect(providerWide).toEqual(["called"])
    expect(processWide).toEqual([])
  })
})
