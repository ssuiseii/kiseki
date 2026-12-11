/**
 * Ungrouped token re-registration with a changed bucket spec.
 *
 * Un-skipped after the Validation Cloud merge (main 592936f), which
 * landed the shared-bucket registry. Re-registration has no separate
 * entry point: building a second adapter with `createPoolAdapter`
 * against the same shared `BucketRegistry` IS the re-registration —
 * the pool constructor calls `registry.get`, which fetches the existing
 * state and syncs the new spec in place.
 *
 * Resolved semantics (this is what the merge implements, in
 * `packages/engine/src/bucket.ts`, `BucketRegistry.get` /
 * `syncBucketsInPlace`): with the same bucket count, capacity and
 * refill are updated in place and the remaining credits are KEPT,
 * clamped to the new capacity — a re-registration is not a fresh full
 * bucket. Only a changed bucket COUNT rebuilds the array at full
 * credits. This resolves the open semantic the skipped draft left
 * behind: test 1 asserts the clamped remainder (1 credit kept of the
 * new capacity 100), not a full bucket, exactly as the draft's fallback
 * instructed.
 *
 * `adapter.weight()` is total headroom — a fraction in [0, 1], not
 * remaining credits — so credit assertions read the registry directly
 * via `bucketRegistry.peek(...).credits(0)`. The skipped draft asserted
 * `weight()` values of 1 / 5 / 50 / 100 as if it were credits; those
 * numbers were wrong against the merged implementation and are replaced
 * by credit assertions plus the matching headroom fractions.
 */

import { describe, expect, test } from "vitest"
import {
  BucketRegistry,
  createPoolAdapter,
  silentLogger,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "../src/index.js"
import { fakeJsonRpcFetch, smokeAdapter } from "@kiseki/testkit"

const TOKEN_A = "token-a"
const TOKEN_B = "token-b"
const PROVIDER = "test"

function depsWithSharedRegistry(): CoreDeps {
  return {
    bucketRegistry: new BucketRegistry(() => 0),
    logger: silentLogger,
    now: () => 0,
    fetchImpl: fakeJsonRpcFetch("eth_blockNumber", "0x1"),
  }
}

function adapterFor(
  name: string,
  token: string,
  capacity: number,
  deps: CoreDeps,
  label = "key-a",
) {
  const cfg: ProviderInstanceConfig = {
    name,
    provider: PROVIDER,
    package: "@kiseki/test",
    url_template: "https://example.invalid/{apikey}",
    apikeys: [{ token, label, buckets: [{ capacity, refill_per_second: 0 }] }],
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  }
  return createPoolAdapter(cfg, deps)
}

/** Remaining credits of an ungrouped token, read from the registry. */
const creditsOf = (deps: CoreDeps, token: string): number[] =>
  deps.bucketRegistry.peek(PROVIDER, token)?.credits(0) ?? []

/** Declared capacity of an ungrouped token's single bucket. */
const capacityOf = (deps: CoreDeps, token: string): number =>
  deps.bucketRegistry.peek(PROVIDER, token)?.buckets[0]?.capacity ?? -1

describe("ungrouped token re-registration with a changed bucket spec", () => {
  test("an ungrouped token re-registered with a larger capacity keeps its remaining credit, clamped to the new capacity", async () => {
    const deps = depsWithSharedRegistry()
    const before = adapterFor("test-a", TOKEN_A, 10, deps)
    for (let i = 0; i < 9; i += 1) {
      const outcome = await smokeAdapter(before, "ethereum", "eth_blockNumber")
      expect(outcome.kind).toBe("success")
    }
    expect(creditsOf(deps, TOKEN_A)).toEqual([1])
    expect(before.weight()).toBe(0.1)

    // Re-registration: same token, larger capacity, same bucket count.
    // The 1 remaining credit is kept, not reset to the new capacity.
    const after = adapterFor("test-a", TOKEN_A, 100, deps)
    expect(capacityOf(deps, TOKEN_A)).toBe(100)
    expect(creditsOf(deps, TOKEN_A)).toEqual([1])
    expect(after.weight()).toBe(0.01)

    // It serves from the kept remainder: one more request, then dry.
    expect((await smokeAdapter(after, "ethereum", "eth_blockNumber")).kind).toBe("success")
    expect(creditsOf(deps, TOKEN_A)).toEqual([0])
    expect((await smokeAdapter(after, "ethereum", "eth_blockNumber")).kind).toBe(
      "rate_limited",
    )
  })

  test("an ungrouped token re-registered with a smaller capacity is capped at the new capacity", async () => {
    const deps = depsWithSharedRegistry()
    const before = adapterFor("test-a", TOKEN_A, 100, deps)
    expect(creditsOf(deps, TOKEN_A)).toEqual([100])
    expect(before.weight()).toBe(1)

    // Re-registration: the full 100 credits are clamped to the new cap.
    const after = adapterFor("test-a", TOKEN_A, 5, deps)
    expect(capacityOf(deps, TOKEN_A)).toBe(5)
    expect(creditsOf(deps, TOKEN_A)).toEqual([5])
    expect(after.weight()).toBe(1)

    // The new cap binds: five requests, then dry.
    for (let i = 0; i < 5; i += 1) {
      expect((await smokeAdapter(after, "ethereum", "eth_blockNumber")).kind).toBe("success")
    }
    expect((await smokeAdapter(after, "ethereum", "eth_blockNumber")).kind).toBe(
      "rate_limited",
    )
  })

  test("re-registering one ungrouped token leaves another token's bucket untouched", async () => {
    const deps = depsWithSharedRegistry()
    const first = adapterFor("test-a", TOKEN_A, 10, deps)
    const second = adapterFor("test-b", TOKEN_B, 10, deps, "key-b")
    for (let i = 0; i < 9; i += 1) {
      const outcome = await smokeAdapter(first, "ethereum", "eth_blockNumber")
      expect(outcome.kind).toBe("success")
    }
    expect(creditsOf(deps, TOKEN_A)).toEqual([1])
    expect(first.weight()).toBe(0.1)
    expect(creditsOf(deps, TOKEN_B)).toEqual([10])
    expect(second.weight()).toBe(1)

    // Re-register token B only, with a larger capacity: its own
    // remaining credit is kept, and token A is untouched.
    const secondAfter = adapterFor("test-b", TOKEN_B, 50, deps, "key-b")
    expect(capacityOf(deps, TOKEN_B)).toBe(50)
    expect(creditsOf(deps, TOKEN_B)).toEqual([10])
    expect(secondAfter.weight()).toBe(0.2)
    expect(creditsOf(deps, TOKEN_A)).toEqual([1])
    expect(first.weight()).toBe(0.1)
  })
})
