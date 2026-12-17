/**
 * Gateway single-attempt archive-depth pre-flight, and runtime-note
 * consultation on the gateway paths.
 *
 * A historical state read is judged from the chain head before any call
 * for the requested method: one eth_blockNumber fetches the head (cached
 * 2s per chain), and a provider whose archive depth does not reach the
 * requested block is rejected with -32006 and data cap "archive" — with
 * zero attempts for the method itself. A `latest` read needs no head at
 * all. Capability notes recorded by an earlier attempt are consulted
 * before the next attempt is spent.
 */

import { describe, expect, test } from "vitest"
import { Context } from "cordis"
import {
  KisekiEngine,
  type MethodLimitProfile,
  type ProviderAdapter,
  type ProviderOutcome,
} from "@kiseki/engine"
import { createApp } from "../src/server.js"
import type { GatewayConfig } from "../src/config.js"

const ADDRESS = "0x0000000000000000000000000000000000000001"

type Behaviour = (method: string) => ProviderOutcome

function makeEngine(
  chain: string,
  stateDepth: number | null,
  head: number,
  behaviour?: Behaviour,
  limits: readonly MethodLimitProfile[] = [],
): {
  engine: KisekiEngine
  name: string
  attempts: (method: string) => number
  totalAttempts: () => number
  timeoutMsFor: (method: string) => number | undefined
} {
  const engine = new KisekiEngine(new Context())
  const name = `fake-${chain}-node`
  const attemptsByMethod = new Map<string, number>()
  const timeoutByMethod = new Map<string, number>()
  const adapter: ProviderAdapter = {
    name,
    provider: "fake",
    capability: () => ({
      methods: ["eth_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth,
    }),
    limits: () => limits,
    weight: () => 1,
    earliestReadyAt: () => 0,
    misconfigured: () => undefined,
    attempt: async (group): Promise<ProviderOutcome> => {
      const method = group.items[0]?.method ?? ""
      attemptsByMethod.set(method, (attemptsByMethod.get(method) ?? 0) + 1)
      timeoutByMethod.set(method, group.timeoutMs)
      if (behaviour !== undefined) return behaviour(method)
      if (method === "eth_blockNumber") {
        return {
          kind: "success",
          entries: [{ originalIndex: 0, ok: true, result: `0x${head.toString(16)}` }],
        }
      }
      if (method === "eth_getLogs") {
        return { kind: "success", entries: [{ originalIndex: 0, ok: true, result: [] }] }
      }
      return { kind: "success", entries: [{ originalIndex: 0, ok: true, result: "0x1" }] }
    },
  }
  engine.registry.register({
    name,
    provider: "fake",
    packageName: "@kiseki/fake",
    chains: [chain],
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth,
    apikeys: [{ label: "a", identityDigest: "0".repeat(64) }],
    limits,
  })
  engine.registerAdapter(name, adapter)
  return {
    engine,
    name,
    attempts: (method: string) => attemptsByMethod.get(method) ?? 0,
    totalAttempts: () => [...attemptsByMethod.values()].reduce((sum, count) => sum + count, 0),
    timeoutMsFor: (method: string) => timeoutByMethod.get(method),
  }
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

const balanceRequest = (block: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "eth_getBalance",
  params: [ADDRESS, block],
})

describe("gateway single-attempt archive-depth pre-flight", () => {
  test("eth_getBalance at Arbitrum block 1 is refused -32006 cap archive, 0 attempts for the method", async () => {
    // Head 1,000, depth 100: block 1 sits 999 blocks back, far past
    // the window. The one eth_blockNumber that fetches the head is the
    // only upstream call; the balance itself is never attempted.
    const { engine, attempts } = makeEngine("arbitrum", 100, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "arbitrum", balanceRequest("0x1"))
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.message).toContain("needs archive depth on")
    expect(json.error.data).toEqual({ chain: "arbitrum", method: "eth_getBalance", cap: "archive" })
    expect(attempts("eth_blockNumber")).toBe(1)
    expect(attempts("eth_getBalance")).toBe(0)
  })

  test("eth_getBalance at an old Optimism block is refused -32006 cap archive", async () => {
    // Unmeasured depth allows only the last 128 blocks: block 1 at
    // head 1,000 is history this provider is not trusted to serve.
    const { engine, attempts } = makeEngine("optimism", null, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "optimism", balanceRequest("0x1"))
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.data).toEqual({ chain: "optimism", method: "eth_getBalance", cap: "archive" })
    expect(attempts("eth_blockNumber")).toBe(1)
    expect(attempts("eth_getBalance")).toBe(0)
  })

  test("eth_getBalance inside the depth window is served", async () => {
    // Block 950 sits 50 blocks behind head 1,000, inside depth 100.
    const { engine, attempts } = makeEngine("arbitrum", 100, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "arbitrum", balanceRequest("0x3b6"))
    expect(status).toBe(200)
    expect(json.result).toBe("0x1")
    expect(attempts("eth_blockNumber")).toBe(1)
    expect(attempts("eth_getBalance")).toBe(1)
  })

  test("eth_getBalance at latest needs no head fetch at all", async () => {
    const { engine, attempts, totalAttempts } = makeEngine("arbitrum", 100, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "arbitrum", balanceRequest("latest"))
    expect(status).toBe(200)
    expect(json.result).toBe("0x1")
    expect(totalAttempts()).toBe(1)
    expect(attempts("eth_blockNumber")).toBe(0)
    expect(attempts("eth_getBalance")).toBe(1)
  })

  test("a block exactly at the depth boundary is served", async () => {
    // Head 1,000, depth 100: block 900 is exactly 100 back, eligible.
    const { engine, attempts } = makeEngine("arbitrum", 100, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "arbitrum", balanceRequest("0x384"))
    expect(status).toBe(200)
    expect(json.result).toBe("0x1")
    expect(attempts("eth_getBalance")).toBe(1)
  })

  test("a block one past the depth boundary is refused", async () => {
    // Block 899 is 101 back, one past depth 100.
    const { engine, attempts } = makeEngine("arbitrum", 100, 1000)
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "arbitrum", balanceRequest("0x383"))
    expect(status).toBe(200)
    expect(json.error.code).toBe(-32006)
    expect(json.error.data).toEqual({ chain: "arbitrum", method: "eth_getBalance", cap: "archive" })
    expect(attempts("eth_getBalance")).toBe(0)
  })

  test("eth_getProof is judged by its per-method profile depth, not the instance depth", async () => {
    // The instance claims full-archive state, but its eth_getProof
    // profile reaches only 128 blocks back (a sliding trie window).
    // A proof at block 1 with head 1,000 must be refused pre-flight,
    // while a balance at the same block is served by the instance
    // depth. The proof's block parameter is params[2].
    const proofProfile: MethodLimitProfile = {
      method: "eth_getProof",
      maxBlockRange: null,
      maxResults: null,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: 128,
    }
    const { engine, attempts } = makeEngine("bsc", Number.POSITIVE_INFINITY, 1000, undefined, [
      proofProfile,
    ])
    const app = createApp(engine, makeConfig())
    const proof = await post(app, "bsc", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getProof",
      params: [ADDRESS, [], "0x1"],
    })
    expect(proof.status).toBe(200)
    expect(proof.json.error.code).toBe(-32006)
    expect(proof.json.error.data).toEqual({ chain: "bsc", method: "eth_getProof", cap: "archive" })
    expect(attempts("eth_getProof")).toBe(0)
    const balance = await post(app, "bsc", balanceRequest("0x1"))
    expect(balance.json.result).toBe("0x1")
    expect(attempts("eth_getBalance")).toBe(1)
  })

  test("eth_getProof inside its profile window is served", async () => {
    // Block 950 is 50 behind head 1,000, inside the 128-block proof
    // window.
    const proofProfile: MethodLimitProfile = {
      method: "eth_getProof",
      maxBlockRange: null,
      maxResults: null,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: 128,
    }
    const { engine, attempts } = makeEngine("bsc", Number.POSITIVE_INFINITY, 1000, undefined, [
      proofProfile,
    ])
    const app = createApp(engine, makeConfig())
    const { status, json } = await post(app, "bsc", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getProof",
      params: [ADDRESS, [], "0x3b6"],
    })
    expect(status).toBe(200)
    expect(json.result).toBe("0x1")
    expect(attempts("eth_getProof")).toBe(1)
  })
})

describe("gateway attempt timeouts", () => {
  test("chunked eth_getLogs runs under a deadline that covers the bounded wait", async () => {
    // The dispatcher bounds a chunk's wait for a ready provider at
    // thirty seconds, bounded in turn by the group deadline. The
    // gateway must hand it a deadline above that wait budget or a
    // sole rate-limited provider fails despite refilling in time.
    const { engine, timeoutMsFor } = makeEngine("ethereum", Number.POSITIVE_INFINITY, 1000)
    const app = createApp(engine, makeConfig())
    const { json } = await post(app, "ethereum", {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: "0x0", toBlock: "0x9" }],
    })
    expect(json.result).toEqual([])
    expect(timeoutMsFor("eth_getLogs")).toBe(90_000)
  })

  test("a single attempt gets thirty seconds", async () => {
    const { engine, timeoutMsFor } = makeEngine("ethereum", Number.POSITIVE_INFINITY, 1000)
    const app = createApp(engine, makeConfig())
    const { json } = await post(app, "ethereum", balanceRequest("latest"))
    expect(json.result).toBe("0x1")
    expect(timeoutMsFor("eth_getBalance")).toBe(30_000)
  })
})

describe("gateway consults runtime capability notes", () => {
  test("a method note skips the instance on the next single-attempt request", async () => {
    const unsupportedBalance: Behaviour = (method) => {
      if (method === "eth_getBalance") {
        return {
          kind: "unsupported",
          items: [
            {
              originalIndex: 0,
              method,
              cap: "method",
              providerError: { code: -32601, message: "Method not found" },
            },
          ],
        }
      }
      return { kind: "success", entries: [{ originalIndex: 0, ok: true, result: "0x1" }] }
    }
    const { engine, name, attempts } = makeEngine("ethereum", Infinity, 1000, unsupportedBalance)
    const app = createApp(engine, makeConfig())
    const first = await post(app, "ethereum", balanceRequest("latest"))
    expect(first.json.error.code).toBe(-32006)
    expect(attempts("eth_getBalance")).toBe(1)
    expect(engine.notes.hasMethodNote(name, "eth_getBalance")).toBe(true)
    // The second identical request is refused from the note alone:
    // no second attempt is spent re-learning the mismatch.
    const second = await post(app, "ethereum", balanceRequest("latest"))
    expect(second.json.error.code).toBe(-32006)
    expect(attempts("eth_getBalance")).toBe(1)
  })

  test("an eth_blockNumber note skips the instance on the next head fetch", async () => {
    const unsupportedHead: Behaviour = (method) => {
      if (method === "eth_blockNumber") {
        return {
          kind: "unsupported",
          items: [
            {
              originalIndex: 0,
              method,
              cap: "method",
              providerError: { code: -32601, message: "Method not found" },
            },
          ],
        }
      }
      return { kind: "success", entries: [{ originalIndex: 0, ok: true, result: [] }] }
    }
    const { engine, name, attempts } = makeEngine("ethereum", Infinity, 1000, unsupportedHead)
    const app = createApp(engine, makeConfig())
    const logsRequest = {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: "0x0", toBlock: "0x9" }],
    }
    const first = await post(app, "ethereum", logsRequest)
    expect(first.json.error.code).toBe(-32006)
    expect(attempts("eth_blockNumber")).toBe(1)
    expect(engine.notes.hasMethodNote(name, "eth_blockNumber")).toBe(true)
    // The head fetch consults the note too: the second request spends
    // no further attempt on an instance proven unable to answer it.
    const second = await post(app, "ethereum", logsRequest)
    expect(second.json.error.code).toBe(-32006)
    expect(attempts("eth_blockNumber")).toBe(1)
    expect(attempts("eth_getLogs")).toBe(0)
  })
})
