/**
 * Per-instance key health: a chain-scoped rejection must not poison the
 * other chain instances that share the same (provider, token).
 *
 * Regression for the Ankr Optimism 403 measured live 2026-12-10: one 403
 * ("API key is not allowed to access blockchain") marked the shared
 * ApiKeyState misconfigured, so every Ankr Node API chain answered -32008
 * (first E2E run: 4/17; the same run without Optimism configured: 17/17).
 *
 * Credits stay shared (the upstream meters per key), so a 429 on one chain
 * still blocks the others through their credit check — only the health
 * diagnosis is per-instance.
 */

import { describe, expect, test } from "vitest"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "../src/index.js"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"

const TOKEN = "test-key"
const BUCKETS = [{ capacity: 15, refill_per_second: 15 }]

/** The 403 body Ankr returns for a key not allowed on a chain (verbatim, 2026-12-10). */
const ankrForbidden = {
  jsonrpc: "2.0",
  id: 1,
  error: { code: -32052, message: "API key is not allowed to access blockchain" },
}

/** Ankr-shaped fetch: Optimism rejects the key, Ethereum answers normally. */
const ankrFetch = (): typeof fetch =>
  (async (input: unknown) => {
    const url = String(input)
    if (url.includes("/optimism/")) {
      return new Response(JSON.stringify(ankrForbidden), {
        status: 403,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

const adapterFor = (chain: "ethereum" | "optimism", deps: CoreDeps) => {
  const cfg: ProviderInstanceConfig = {
    name: `ankr-node-${chain}`,
    provider: "ankr-node",
    package: "@kiseki/ankr",
    url_template: `https://rpc.ankr.com/${chain}/{apikey}`,
    apikeys: [{ token: TOKEN, label: "ankr-node-a", buckets: BUCKETS }],
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  }
  return createPoolAdapter(cfg, deps)
}

describe("per-instance key health", () => {
  test("an Optimism 403 does not kill Ethereum on the same key", async () => {
    const deps = makeTestDeps(ankrFetch())
    const optimism = adapterFor("optimism", deps)
    const ethereum = adapterFor("ethereum", deps)

    const optimismOutcome = await smokeAdapter(optimism, "optimism", "eth_blockNumber")
    expect(optimismOutcome.kind).toBe("misconfigured")
    if (optimismOutcome.kind === "misconfigured") {
      expect(optimismOutcome.status).toBe(403)
    }
    expect(optimism.misconfigured()).toBeDefined()

    // Same (provider, token), different instance: must still serve.
    const ethereumOutcome = await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")
    expect(ethereumOutcome.kind).toBe("success")
    if (ethereumOutcome.kind === "success") {
      expect(ethereumOutcome.entries[0]?.ok).toBe(true)
      if (ethereumOutcome.entries[0]?.ok) {
        expect(ethereumOutcome.entries[0].result).toBe("0x1955a59")
      }
    }
    expect(ethereum.misconfigured()).toBeUndefined()
    // The shared credits were not parked by the other instance's rejection.
    expect(ethereum.weight()).toBeGreaterThan(0)
  })

  test("a genuinely wrong key is still misconfigured on every instance", async () => {
    const forbiddenEverywhere = (async () =>
      new Response(JSON.stringify(ankrForbidden), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as typeof fetch
    const deps = makeTestDeps(forbiddenEverywhere)
    const optimism = adapterFor("optimism", deps)
    const ethereum = adapterFor("ethereum", deps)

    expect((await smokeAdapter(optimism, "optimism", "eth_blockNumber")).kind).toBe(
      "misconfigured",
    )
    expect((await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")).kind).toBe(
      "misconfigured",
    )
    expect(optimism.misconfigured()).toBeDefined()
    expect(ethereum.misconfigured()).toBeDefined()
  })

  test("a 429 on one chain still blocks the others through shared credits", async () => {
    const rateLimitedFetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes("/optimism/")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: 15, message: "You reached free plan rate limit" },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const deps = makeTestDeps(rateLimitedFetch)
    const optimism = adapterFor("optimism", deps)
    const ethereum = adapterFor("ethereum", deps)

    expect((await smokeAdapter(optimism, "optimism", "eth_blockNumber")).kind).toBe(
      "rate_limited",
    )
    // The 429 drained the shared buckets, so Ethereum cannot serve either —
    // but it answers rate_limited (a capacity fact), not misconfigured.
    expect((await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")).kind).toBe(
      "rate_limited",
    )
    expect(ethereum.misconfigured()).toBeUndefined()
  })
})
