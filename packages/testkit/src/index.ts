/**
 * `@kiseki/testkit` — shared provider test helpers.
 *
 * Follows the Cordis `@cordisjs/fs-conformance` precedent: one small
 * package that every provider's tests use, so a provider is judged by the
 * same harness. Only ~20–40 lines per provider are saved today (most of a
 * provider test is provider-specific assertions), so this stays small on
 * purpose: a fake fetch, test deps, and one smoke call.
 */

import {
  BucketRegistry,
  isCanonicalMethod,
  parseCanonicalResult,
  silentLogger,
  type CanonicalMethod,
  type CoreDeps,
  type MethodTranslation,
  type ProviderAdapter,
} from "@kiseki/engine"

/** Test deps: fresh buckets, silent logger, frozen clock, injected fetch. */
export function makeTestDeps(fetchImpl?: typeof fetch): CoreDeps {
  return {
    bucketRegistry: new BucketRegistry(() => 0),
    logger: silentLogger,
    now: () => 0,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  }
}

/** A fetch that answers every JSON-RPC call with `result`. */
export function fakeJsonRpcFetch(
  _method: string,
  result: unknown,
): typeof fetch {
  return (async (_input: unknown, _init?: unknown) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result })
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
}

/**
 * One smoke call through a real adapter: `method` on `chain` with `params`.
 * Returns the entries the adapter produced. A provider conformance test
 * asserts on these instead of re-building groups and pools by hand.
 */
export async function smokeAdapter(
  adapter: ProviderAdapter,
  chain: string,
  method: string,
  params: unknown[] = [],
) {
  const outcome = await adapter.attempt(
    {
      chain,
      items: [{ originalIndex: 0, id: 1, method, params, historical: false }],
      needsArchive: false,
      idempotency: "READ",
      timeoutMs: 10_000,
    },
    { attempt: 0, logger: silentLogger, now: () => 0 },
  )
  return outcome
}

/**
 * Conformance check for one translation: `mapRequest` must accept the
 * canonical params, `mapResponse` must turn the upstream payload into a
 * result that validates against the canonical schema (`parseCanonicalResult`).
 * Throws with a readable message on the first failure; returns the
 * validated canonical result so the test can assert on its fields.
 *
 * For `transport: "http"` translations the "upstream result" is the parsed
 * REST body (or the array of bodies, in step order, for a multi-step plan).
 */
export function checkTranslation(
  translation: MethodTranslation,
  params: readonly unknown[],
  chain: string,
  upstreamResult: unknown,
): unknown {
  if (translation.buildRpcPlan !== undefined) {
    const plan = translation.buildRpcPlan(params, chain)
    const planRefused =
      plan === undefined ||
      (Array.isArray(plan) && plan.length === 0) ||
      (typeof plan === "object" && !Array.isArray(plan) && "unservable" in plan) ||
      (typeof plan === "object" && !Array.isArray(plan) && "done" in plan)
    if (planRefused) {
      throw new Error(
        `checkTranslation: ${translation.canonical} buildRpcPlan rejected valid params`,
      )
    }
  } else if (translation.mapRequest !== undefined) {
    const mapped = translation.mapRequest(params, chain)
    if (mapped === undefined) {
      throw new Error(
        `checkTranslation: ${translation.canonical} mapRequest rejected valid params`,
      )
    }
  }
  const result = translation.mapResponse(upstreamResult, params, chain)
  if (!isCanonicalMethod(translation.canonical)) {
    throw new Error(`checkTranslation: unknown canonical method ${translation.canonical}`)
  }
  const parsed = parseCanonicalResult(translation.canonical as CanonicalMethod, result)
  if (parsed === undefined) {
    throw new Error(
      `checkTranslation: ${translation.canonical} mapResponse did not produce a canonical result: ${JSON.stringify(result)}`,
    )
  }
  return parsed
}

/**
 * The negative half of `checkTranslation`: `mapRequest` (or
 * `buildHttpRequest`) must return `undefined` for these params, i.e. the
 * provider refuses them as invalid instead of sending a doomed call.
 */
export function checkTranslationRejects(
  translation: MethodTranslation,
  params: readonly unknown[],
  chain: string,
): void {
  // A plan translation runs its plan; `mapRequest` is not consulted.
  const fromMap =
    translation.buildRpcPlan === undefined ? translation.mapRequest?.(params, chain) : undefined
  const fromHttp = translation.buildHttpRequest?.(params, chain)
  const fromPlan = translation.buildRpcPlan?.(params, chain)
  // `{ unservable }` is also a refusal (regroup, not a send) for HTTP
  // and RPC-plan translations; only a concrete descriptor/step list
  // counts as accepted.
  const httpAccepted =
    fromHttp !== undefined &&
    !(typeof fromHttp === "object" && !Array.isArray(fromHttp) && "unservable" in fromHttp)
  const planAccepted =
    fromPlan !== undefined &&
    !(Array.isArray(fromPlan) && fromPlan.length === 0) &&
    !(typeof fromPlan === "object" && !Array.isArray(fromPlan) && "unservable" in fromPlan) &&
    !(typeof fromPlan === "object" && !Array.isArray(fromPlan) && "done" in fromPlan)
  if (fromMap !== undefined || httpAccepted || planAccepted) {
    throw new Error(
      `checkTranslationRejects: ${translation.canonical} accepted params it should refuse`,
    )
  }
}

/** A translation table must not serve this canonical method. */
export function assertTranslationAbsent(
  translations: readonly MethodTranslation[],
  canonical: string,
): void {
  const found = translations.find((translation) => translation.canonical === canonical)
  if (found !== undefined) {
    throw new Error(
      `assertTranslationAbsent: ${canonical} is served by ${found.upstream} but must not be`,
    )
  }
}

