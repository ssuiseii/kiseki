import { describe, expect, test } from "vitest"
import { createPoolAdapter, type ProviderInstanceConfig } from "@kiseki/engine"
import { fakeJsonRpcFetch, makeTestDeps, smokeAdapter } from "../src/index"

const cfg: ProviderInstanceConfig = {
  name: "test-ethereum",
  provider: "test",
  package: "@kiseki/generic",
  url_template: "https://example.invalid/{apikey}",
  apikeys: [{ token: "key-1", label: "a", buckets: [{ capacity: 100, refill_per_second: 100 }] }],
  methods: ["eth_*"],
  logsDepth: 128,
  stateDepth: 128,
}

describe("testkit smoke", () => {
  test("a real pool adapter answers eth_chainId through a fake fetch", async () => {
    const deps = makeTestDeps(fakeJsonRpcFetch("eth_chainId", "0x1"))
    const adapter = createPoolAdapter(cfg, deps)
    const outcome = await smokeAdapter(adapter, "ethereum", "eth_chainId")
    expect(outcome.kind).toBe("success")
    if (outcome.kind === "success") {
      expect(outcome.entries[0]?.ok).toBe(true)
      if (outcome.entries[0]?.ok) expect(outcome.entries[0].result).toBe("0x1")
    }
  })
})
