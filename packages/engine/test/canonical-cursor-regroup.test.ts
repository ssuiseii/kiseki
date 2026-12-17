/**
 * A JSON-RPC translation whose `mapRequest` returns `unservableRequest`
 * regroups the item instead of failing it: the params are valid, this
 * upstream just cannot represent them (the case that matters is a
 * `nextPage` cursor another provider issued). No fetch may be sent for
 * a regrouped item.
 */

import { describe, expect, test } from "vitest"
import {
  createPoolAdapter,
  isUnservableRequest,
  unservableRequest,
  type MethodTranslation,
  type ProviderInstanceConfig,
} from "../src/index.js"
import { makeTestDeps, smokeAdapter } from "@kiseki/testkit"

const ADDRESS = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045"

describe("isUnservableRequest", () => {
  test("recognizes only the branded regroup signal", () => {
    expect(isUnservableRequest(unservableRequest("nextPage"))).toBe(true)
    // A plain params-shaped object must never be mistaken for the signal.
    expect(isUnservableRequest({ unservable: "nextPage" })).toBe(false)
    expect(isUnservableRequest([{ unservable: "nextPage" }])).toBe(false)
    expect(isUnservableRequest("nextPage")).toBe(false)
    expect(isUnservableRequest(undefined)).toBe(false)
  })
})

describe("mapRequest regroup signal", () => {
  test("an unservable mapping regroups with no fetch sent", async () => {
    let fetches = 0
    const countingFetch = (async () => {
      fetches += 1
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const translation: MethodTranslation = {
      canonical: "kiseki_getTransactionsByAddress",
      upstream: "fake_getTransactionsByAddress",
      mapRequest: () => unservableRequest("nextPage"),
      mapResponse: (result) => result,
    }
    const cfg: ProviderInstanceConfig = {
      name: "fake-ethereum",
      provider: "fake",
      package: "@kiseki/fake",
      url_template: "https://example.invalid/{apikey}",
      apikeys: [
        { token: "test-key", label: "fake-a", buckets: [{ capacity: 15, refill_per_second: 15 }] },
      ],
      methods: ["fake_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    const adapter = createPoolAdapter(cfg, makeTestDeps(countingFetch), {
      translations: [translation],
    })

    const outcome = await smokeAdapter(adapter, "ethereum", "kiseki_getTransactionsByAddress", [
      { address: ADDRESS, nextPage: "cursor-from-another-provider" },
    ])
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind === "unsupported") {
      expect(outcome.items).toHaveLength(1)
      expect(outcome.items[0]?.cap).toBe("params")
      expect(outcome.items[0]?.method).toBe("kiseki_getTransactionsByAddress")
    }
    expect(fetches).toBe(0)
  })
})
