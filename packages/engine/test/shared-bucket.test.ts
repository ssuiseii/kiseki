/**
 * Shared bucket groups: keys that declare the same `sharedBucket` name
 * share one bucket array within a provider, even though each key keeps
 * its own token. The group is the unit the upstream meters (one account,
 * one limit); the token is only how a request is addressed.
 *
 * Only the credits are shared. Health stays per pool instance (a 403 on
 * one chain must not park the other), and a different group name — or no
 * group name — is a different budget.
 */

import { describe, expect, test } from "vitest"
import {
  ApiKeyState,
  BucketRegistry,
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "../src/index.js"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"

const PROVIDER = "shared-test"
const BUCKETS = [{ capacity: 2, refill_per_second: 2 }]

/** A fetch that answers every JSON-RPC call with `result`, recording URLs. */
const recordingFetch = (seen: { urls: string[] }): typeof fetch =>
  (async (input: unknown) => {
    seen.urls.push(String(input))
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

const adapterFor = (
  chain: string,
  token: string,
  deps: CoreDeps,
  sharedBucket?: string,
) => {
  const cfg: ProviderInstanceConfig = {
    name: `${PROVIDER}-${chain}`,
    provider: PROVIDER,
    package: "@kiseki/shared-test",
    url_template: `https://example.invalid/${chain}/{apikey}`,
    apikeys: [
      {
        token,
        label: `${PROVIDER}-${chain}`,
        buckets: BUCKETS,
        ...(sharedBucket === undefined ? {} : { sharedBucket }),
      },
    ],
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  }
  return createPoolAdapter(cfg, deps)
}

describe("shared bucket groups", () => {
  test("two chains, different tokens, same group share one bucket array", async () => {
    const seen: { urls: string[] } = { urls: [] }
    const deps = makeTestDeps(recordingFetch(seen))
    const ethereum = adapterFor("ethereum", "key-eth", deps, "team-a")
    const bsc = adapterFor("bsc", "key-bsc", deps, "team-a")

    // Same array reference, not a copy: a deduction through one state is
    // visible through the other.
    const ethState = deps.bucketRegistry.peek(PROVIDER, "key-eth")
    const bscState = deps.bucketRegistry.peek(PROVIDER, "key-bsc")
    expect(ethState).toBeDefined()
    expect(bscState).toBeDefined()
    expect(ethState!.buckets).toBe(bscState!.buckets)
    expect(ethState!.token).toBe("key-eth")
    expect(bscState!.token).toBe("key-bsc")

    expect(ethereum.weight()).toBe(1)
    expect(bsc.weight()).toBe(1)

    // One request on Ethereum costs 1 of the shared capacity-2 bucket.
    expect((await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(ethereum.weight()).toBe(0.5)
    expect(bsc.weight()).toBe(0.5)
    expect(ethState!.credits(0)).toEqual([1])
    expect(bscState!.credits(0)).toEqual([1])

    // The second request, on BSC, spends the last shared credit.
    expect((await smokeAdapter(bsc, "bsc", "eth_blockNumber")).kind).toBe("success")
    expect(ethereum.weight()).toBe(0)
    expect(bsc.weight()).toBe(0)
    expect((await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")).kind).toBe(
      "rate_limited",
    )

    // Each chain still sent with its own key: sharing the bucket array
    // never shares the token.
    expect(seen.urls).toEqual([
      "https://example.invalid/ethereum/key-eth",
      "https://example.invalid/bsc/key-bsc",
    ])
  })

  test("a different group name is a different budget", async () => {
    const deps = makeTestDeps(recordingFetch({ urls: [] }))
    const teamA = adapterFor("ethereum", "key-a-eth", deps, "team-a")
    const teamB = adapterFor("ethereum", "key-b-eth", deps, "team-b")

    expect(deps.bucketRegistry.peek(PROVIDER, "key-a-eth")!.buckets).not.toBe(
      deps.bucketRegistry.peek(PROVIDER, "key-b-eth")!.buckets,
    )

    // Drain team-a completely: two requests on its capacity-2 bucket.
    expect((await smokeAdapter(teamA, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect((await smokeAdapter(teamA, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(teamA.weight()).toBe(0)

    // Team-b is untouched.
    expect(teamB.weight()).toBe(1)
    expect((await smokeAdapter(teamB, "ethereum", "eth_blockNumber")).kind).toBe("success")
  })

  test("without a group name each token keeps its own buckets", async () => {
    const deps = makeTestDeps(recordingFetch({ urls: [] }))
    const first = adapterFor("ethereum", "key-one", deps)
    const second = adapterFor("bsc", "key-two", deps)

    expect(deps.bucketRegistry.peek(PROVIDER, "key-one")!.buckets).not.toBe(
      deps.bucketRegistry.peek(PROVIDER, "key-two")!.buckets,
    )

    expect((await smokeAdapter(first, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(first.weight()).toBe(0.5)
    expect(second.weight()).toBe(1)
  })

  test("the same token still shares one state across instances", async () => {
    const deps = makeTestDeps(recordingFetch({ urls: [] }))
    const first = adapterFor("ethereum", "key-same", deps)
    const second = adapterFor("bsc", "key-same", deps)

    expect(deps.bucketRegistry.peek(PROVIDER, "key-same")).toBeDefined()
    expect((await smokeAdapter(first, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(first.weight()).toBe(0.5)
    expect(second.weight()).toBe(0.5)
  })

  test("health stays per instance while credits are shared", async () => {
    const forbidden = (async (input: unknown) => {
      const url = String(input)
      if (url.includes("/ethereum/")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32052, message: "API key is not allowed to access blockchain" },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1955a59" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const deps = makeTestDeps(forbidden)
    const ethereum = adapterFor("ethereum", "key-eth", deps, "team-a")
    const bsc = adapterFor("bsc", "key-bsc", deps, "team-a")

    expect((await smokeAdapter(ethereum, "ethereum", "eth_blockNumber")).kind).toBe(
      "misconfigured",
    )
    expect(ethereum.misconfigured()).toBeDefined()

    // The rejected attempt still spent one of the two shared credits, so
    // BSC starts at half headroom — but its health is its own.
    expect(bsc.weight()).toBe(0.5)
    expect(bsc.misconfigured()).toBeUndefined()

    // Same shared credits, different diagnosis: BSC still serves.
    expect((await smokeAdapter(bsc, "bsc", "eth_blockNumber")).kind).toBe("success")
    expect(bsc.misconfigured()).toBeUndefined()
  })
})

describe("BucketRegistry shared groups", () => {
  test("one token in two groups fails loudly, without naming the token", () => {
    const registry = new BucketRegistry(() => 0)
    const specs = [{ capacity: 2, refill_per_second: 2 }]
    registry.get("p", "tok-secret-123", specs, "group-a")
    expect(() => registry.get("p", "tok-secret-123", specs, "group-b")).toThrow(
      /already registered in shared bucket group "group-a" but was requested in shared bucket group "group-b"/,
    )
    expect(() => registry.get("p", "tok-secret-123", specs)).toThrow(
      /already registered in shared bucket group "group-a" but was requested in no shared bucket group/,
    )
    try {
      registry.get("p", "tok-secret-123", specs, "group-b")
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).not.toContain("tok-secret-123")
    }
  })

  test("an ungrouped token cannot join a group afterwards", () => {
    const registry = new BucketRegistry(() => 0)
    const specs = [{ capacity: 2, refill_per_second: 2 }]
    registry.get("p", "tok-plain", specs)
    expect(() => registry.get("p", "tok-plain", specs, "group-a")).toThrow(
      /already registered in no shared bucket group but was requested in shared bucket group "group-a"/,
    )
  })

  test("the same group name under another provider is a different group", () => {
    const registry = new BucketRegistry(() => 0)
    const specs = [{ capacity: 2, refill_per_second: 2 }]
    const first = registry.get("provider-one", "tok-1", specs, "team-a")
    const second = registry.get("provider-two", "tok-2", specs, "team-a")
    expect(first.buckets).not.toBe(second.buckets)
  })

  test("rebuilding a shared group keeps every state on the same array", () => {
    const registry = new BucketRegistry(() => 0)
    const first = registry.get("p", "tok-1", [{ capacity: 2, refill_per_second: 2 }], "g")
    const second = registry.get("p", "tok-2", [{ capacity: 2, refill_per_second: 2 }], "g")
    expect(first.buckets).toBe(second.buckets)

    // A deduction through one state is visible through the other.
    first.deduct(1, 0)
    expect(second.credits(0)).toEqual([1])

    // A changed bucket COUNT rebuilds the array in place: both states
    // still hold the same reference, with the new dimensions and full
    // credits — neither is left deducting from a stale array.
    const rebuilt = registry.get(
      "p",
      "tok-1",
      [
        { capacity: 5, refill_per_second: 5 },
        { capacity: 3, refill_per_second: 3 },
      ],
      "g",
    )
    expect(rebuilt.buckets).toBe(first.buckets)
    expect(rebuilt.buckets).toBe(second.buckets)
    expect(rebuilt.buckets).toHaveLength(2)
    expect(first.credits(0)).toEqual([5, 3])
    expect(second.credits(0)).toEqual([5, 3])
  })

  test("retain drops a shared array only when its whole group is gone", () => {
    const registry = new BucketRegistry(() => 0)
    const specs = [{ capacity: 2, refill_per_second: 2 }]
    const first = registry.get("p", "tok-1", specs, "g")
    registry.get("p", "tok-2", specs, "g")
    registry.get("p", "tok-3", specs, "other")
    const sharedArray = first.buckets

    // One member of group "g" is retained: the array survives.
    registry.retain([
      { provider: "p", token: "tok-1" },
      { provider: "p", token: "tok-3" },
    ])
    expect(registry.peek("p", "tok-2")).toBeUndefined()
    expect(registry.peek("p", "tok-1")!.buckets).toBe(sharedArray)

    // The whole group is gone: the array is dropped, so a later key in
    // the same group starts from a fresh full bucket.
    registry.retain([{ provider: "p", token: "tok-3" }])
    const fresh = registry.get("p", "tok-1", specs, "g")
    expect(fresh.buckets).not.toBe(sharedArray)
    expect(fresh.credits(0)).toEqual([2])
  })
})

describe("credit float dust at a refill boundary", () => {
  test("a bucket a hair below the cost still affords it, consistently", () => {
    // Continuous refill can land credits at 0.9999999999999971
    // against a cost of 1 (measured live with a 2.5/second refill):
    // readyAtCredits rounded that deficit to "ready now" while
    // canAffordCredits refused, so a dispatcher trusting readiness
    // sent an attempt the pool answered rate-limited.
    const state = new ApiKeyState("p", "tok", [{ capacity: 12, refill_per_second: 2.5 }], 0)
    state.deduct(11.000000000000003, 0)
    expect(state.credits(0)[0]).toBeLessThan(1)
    expect(state.canAffordCredits(1, 0)).toBe(true)
    expect(state.readyAtCredits(1, 0)).toBe(0)
    state.deduct(1, 0)
    expect(state.credits(0)[0]).toBeGreaterThan(-1e-9)
  })

  test("a real deficit still refuses and reports a future ready time", () => {
    const state = new ApiKeyState("p", "tok", [{ capacity: 12, refill_per_second: 2.5 }], 0)
    state.deduct(11.001, 0)
    expect(state.canAffordCredits(1, 0)).toBe(false)
    expect(state.readyAtCredits(1, 0)).toBeGreaterThan(0)
    // After enough refill the same cost affords cleanly.
    expect(state.canAffordCredits(1, 1)).toBe(true)
  })
})
