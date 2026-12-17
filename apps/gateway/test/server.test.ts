/**
 * Gateway HTTP surface: the -32601 pre-flight restore.
 *
 * A method no configured provider covers on the chain is rejected with
 * -32601 ("<method> is not supported on <chain>",
 * data {chain, method, cap: "method"}) before any upstream call and
 * before any quota is charged (Bun repo, confirmed 6 Dec 2026).
 * -32006 stays for providers that cover the method
 * but are all sick, unsupported, or down — retryable, unlike -32601.
 */

import { describe, expect, test } from "vitest"
import { Context } from "cordis"
import {
  KisekiEngine,
  type ProviderAdapter,
  type ProviderOutcome,
} from "@kiseki/engine"
import { createApp } from "../src/server.js"
import type { GatewayConfig } from "../src/config.js"

type AttemptBehaviour = "success" | "sick" | "unsupported" | "unsupported-params"

function makeEngine(behaviour: AttemptBehaviour = "success"): {
  engine: KisekiEngine
  attempts: () => number
} {
  const engine = new KisekiEngine(new Context())
  let calls = 0
  const adapter: ProviderAdapter = {
    name: "fake-ethereum-node",
    provider: "fake",
    capability: () => ({ methods: ["eth_*"], logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }),
    limits: () => [],
    weight: () => 1,
    earliestReadyAt: () => 0,
    misconfigured: () => undefined,
    attempt: async (group): Promise<ProviderOutcome> => {
      calls += 1
      const method = group.items[0]?.method ?? ""
      if (behaviour === "sick") return { kind: "sick", retryAtMs: 0 }
      if (behaviour === "unsupported" || behaviour === "unsupported-params") {
        return {
          kind: "unsupported",
          items: [
            {
              originalIndex: 0,
              method,
              cap: behaviour === "unsupported-params" ? "params" : "method",
              providerError:
                behaviour === "unsupported-params"
                  ? {
                      code: -32603,
                      message: "params cannot be served by this provider",
                      data: { method, detail: "contract" },
                    }
                  : { code: -32601, message: "Method not found" },
            },
          ],
        }
      }
      const result = method === "eth_getLogs" ? [] : "0x1"
      return {
        kind: "success",
        entries: [{ originalIndex: 0, ok: true, result }],
      }
    },
  }
  engine.registry.register({
    name: "fake-ethereum-node",
    provider: "fake",
    packageName: "@kiseki/fake",
    chains: ["ethereum"],
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
    apikeys: [{ label: "a", identityDigest: "0".repeat(64) }],
  })
  engine.registerAdapter("fake-ethereum-node", adapter)
  return { engine, attempts: () => calls }
}

function makeConfig(): GatewayConfig {
  return {
    server: {
      host: "127.0.0.1",
      port: 8181,
      auth: { methods: ["path"], keys: [{ label: "test", token: "test-key" }] },
    },
    blocked_methods: [],
    plugins: [],
  } as unknown as GatewayConfig
}

async function post(
  app: ReturnType<typeof createApp>,
  chain: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await app.request(`http://localhost/${chain}/test-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: (await response.json()) as Record<string, any> }
}

describe("gateway -32601 pre-flight", () => {
  test("an unserved method is rejected with -32601 and no adapter attempt", async () => {
    const { engine, attempts } = makeEngine()
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "kiseki_getTokenPrice",
      params: [{ contract: "0x0000000000000000000000000000000000000001" }],
    })
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32601)
    expect(json.error.message).toBe("kiseki_getTokenPrice is not supported on ethereum")
    expect(json.error.data).toEqual({ chain: "ethereum", method: "kiseki_getTokenPrice", cap: "method" })
    expect(attempts()).toBe(0)
  })

  test("a served method reaches the adapter", async () => {
    const { engine, attempts } = makeEngine()
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_blockNumber",
      params: [],
    })
    expect(status).toBe(200)
    expect(json.result).toBe("0x1")
    expect(attempts()).toBe(1)
  })

  test("a sick adapter still answers -32006", async () => {
    const { engine, attempts } = makeEngine("sick")
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_blockNumber",
      params: [],
    })
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.message).toBe("no healthy provider for eth_blockNumber on ethereum right now")
    expect(attempts()).toBe(1)
  })

  test("an unsupported outcome stays -32006", async () => {
    const { engine } = makeEngine("unsupported")
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_blockNumber",
      params: [],
    })
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.message).toBe("no healthy provider for eth_blockNumber on ethereum right now")
  })

  test("a params-unsupported outcome says the params are unsupported, not unhealthy", async () => {
    const { engine } = makeEngine("unsupported-params")
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_blockNumber",
      params: [],
    })
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.message).toBe(
      "eth_blockNumber with the contract param is not supported on ethereum",
    )
    expect(json.error.data).toEqual({
      chain: "ethereum",
      method: "eth_blockNumber",
      cap: "params",
      unsupportedParams: ["contract"],
    })
  })

  test("eth_getLogs on a chain no provider covers is -32601, without an attempt", async () => {
    const { engine, attempts } = makeEngine()
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "zksync", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: "0x0", toBlock: "0x9" }],
    })
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32601)
    expect(json.error.message).toBe("eth_getLogs is not supported on zksync")
    expect(json.error.data).toEqual({ chain: "zksync", method: "eth_getLogs", cap: "method" })
    expect(attempts()).toBe(0)
  })

  test("eth_getLogs on a covered chain dispatches and returns logs", async () => {
    const { engine, attempts } = makeEngine()
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: "0x0", toBlock: "0x9" }],
    })
    expect(status).toBe(200)
    expect(json.result).toEqual([])
    // Two attempts: one eth_blockNumber for the head (the archive-depth
    // check, cached 2s per chain), one eth_getLogs dispatch.
    expect(attempts()).toBe(2)
  })
})

describe("gateway toBlock clamping to head", () => {
  // End-to-end wiring proof only: the head the gateway fetches
  // reaches the engine clamp. The clamp cases themselves live in the
  // engine dispatcher tests; this one test exists so dropping the
  // head from the dispatch call fails loudly instead of silently
  // unclamping the gateway path. The fake adapter has a fixed head
  // of 20 (0x14) and records the eth_getLogs filter it receives.
  function makeClampEngine(): {
    engine: KisekiEngine
    getLogsParams: () => Record<string, any>[]
    attempts: () => number
  } {
    const engine = new KisekiEngine(new Context())
    let calls = 0
    const seen: Record<string, any>[] = []
    const adapter: ProviderAdapter = {
      name: "fake-ethereum-node",
      provider: "fake",
      capability: () => ({ methods: ["eth_*"], logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }),
      limits: () => [],
      weight: () => 1,
      earliestReadyAt: () => 0,
      misconfigured: () => undefined,
      attempt: async (group): Promise<ProviderOutcome> => {
        calls += 1
        const method = group.items[0]?.method ?? ""
        if (method === "eth_blockNumber") {
          return {
            kind: "success",
            entries: [{ originalIndex: 0, ok: true, result: "0x14" }],
          }
        }
        if (method === "eth_getLogs") {
          seen.push(group.items[0]?.params?.[0] as Record<string, any>)
          return {
            kind: "success",
            entries: [{ originalIndex: 0, ok: true, result: [] }],
          }
        }
        return {
          kind: "success",
          entries: [{ originalIndex: 0, ok: true, result: "0x1" }],
        }
      },
    }
    engine.registry.register({
      name: "fake-ethereum-node",
      provider: "fake",
      packageName: "@kiseki/fake",
      chains: ["ethereum"],
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
      apikeys: [{ label: "a", identityDigest: "0".repeat(64) }],
    })
    engine.registerAdapter("fake-ethereum-node", adapter)
    return { engine, getLogsParams: () => seen, attempts: () => calls }
  }

  test("a toBlock past the head is clamped to the head", async () => {
    const { engine, getLogsParams } = makeClampEngine()
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: "0x0", toBlock: "0x64" }],
    })
    expect(status).toBe(200)
    expect(json.result).toEqual([])
    expect(getLogsParams()).toHaveLength(1)
    expect(getLogsParams()[0]?.toBlock).toBe("0x14")
    expect(getLogsParams()[0]?.fromBlock).toBe("0x0")
  })

})
