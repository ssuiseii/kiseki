import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { ProviderRegistry } from "../src/provider-registry"

const digest = (provider: string, token: string): string =>
  createHash("sha256").update(`${provider}:${token}`).digest("hex")

const base = {
  name: "ankr-ethereum-node",
  provider: "ankr-node",
  packageName: "@kiseki/ankr",
  chains: ["ethereum"],
  methods: ["eth_*"],
  logsDepth: 128,
  stateDepth: 128,
  apikeys: [{ label: "a", identityDigest: digest("ankr-node", "token-1") }],
}

describe("ProviderRegistry", () => {
  test("registers a provider and lists it per chain", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(registry.names()).toEqual(["ankr-ethereum-node"])
    expect(registry.forChain("ethereum")).toHaveLength(1)
    expect(registry.forChain("base")).toHaveLength(0)
  })

  test("rejects a duplicate instance name", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(() => registry.register(base)).toThrow(/already registered/)
  })

  test("rejects the same apikey label on a different identity", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(() =>
      registry.register({
        ...base,
        name: "ankr-base-node",
        chains: ["base"],
        apikeys: [{ label: "a", identityDigest: digest("ankr-node", "token-2") }],
      }),
    ).toThrow(/label "a" is already used/)
  })

  test("rejects the same identity under a different label", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(() =>
      registry.register({
        ...base,
        name: "ankr-base-node",
        chains: ["base"],
        apikeys: [{ label: "b", identityDigest: digest("ankr-node", "token-1") }],
      }),
    ).toThrow(/already registered under label "a"/)
  })

  test("allows the same identity under the same label on another chain", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(() =>
      registry.register({ ...base, name: "ankr-base-node", chains: ["base"] }),
    ).not.toThrow()
  })

  test("rejects a method covered by a blocked pattern", () => {
    const registry = new ProviderRegistry(["eth_sendRawTransaction"])
    expect(() =>
      registry.register({ ...base, methods: ["eth_*"] }),
    ).toThrow(/is blocked/)
  })

  test("rejects an invalid method pattern", () => {
    const registry = new ProviderRegistry()
    expect(() =>
      registry.register({ ...base, methods: ["et*h_blockNumber"] }),
    ).toThrow(/invalid method pattern/)
  })

  test("unregister removes the provider", () => {
    const registry = new ProviderRegistry()
    registry.register(base)
    expect(registry.unregister("ankr-ethereum-node")).toBe(true)
    expect(registry.names()).toEqual([])
    expect(registry.unregister("ankr-ethereum-node")).toBe(false)
  })
})
