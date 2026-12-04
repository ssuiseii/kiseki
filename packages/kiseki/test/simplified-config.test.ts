import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { BucketRegistry, silentLogger, type DefaultsIndex, type ProviderDefaults } from "upstream-core"
import { buildRegistry } from "../src/registry"
import {
  ConfigError,
  buildModel,
  expandSimpleConfig,
  formatExpandedConfig,
  loadConfigText,
  type LoadOptions,
} from "../src/config/index"
import { main, parseArgs } from "../src/main"

/**
 * Simplified-form expansion ("Penyederhanaan konfigurasi").
 *
 * Every test uses fake keys and no network: expansion is pure config
 * rewriting, and the full-form pipeline below it is already covered by the
 * existing config tests.
 */

const env = {
  KISEKI_KEY_MAIN: "client-main",
  ALCHEMY_KEY_A: "alchemy-a",
  ALCHEMY_KEY_B: "alchemy-b",
  ANKR_KEY: "ankr-main",
  BLOCKSCOUT_API_KEY: "blockscout-main",
}

const options: LoadOptions = { env, registry: buildRegistry() }

/** The proposal §1 example, as a JS object (JSON is valid YAML). */
const example = (): Record<string, unknown> => ({
  server: { auth: { keys: [{ token: "${KISEKI_KEY_MAIN}", label: "main" }] } },
  providers: {
    alchemy: { apikeys: ["${ALCHEMY_KEY_A}", "${ALCHEMY_KEY_B}"] },
    ankr: { apikeys: ["${ANKR_KEY}"] },
    blockscout: { apikeys: ["${BLOCKSCOUT_API_KEY}"] },
  },
  chains: {
    ethereum: { upstreams: ["alchemy", "ankr", "blockscout"] },
    base: { upstreams: ["alchemy", "ankr", "blockscout"] },
  },
})

const load = (value: unknown) => loadConfigText(JSON.stringify(value), options)

/** Mutable access to one chain's upstream list in a fixture object. */
const chainUpstreams = (config: Record<string, unknown>, chain: string): unknown[] =>
  (config.chains as Record<string, { upstreams: unknown[] }>)[chain]!.upstreams

/** Mutable access to one provider's apikey list in a fixture object. */
const providerApikeys = (config: Record<string, unknown>, name: string): unknown[] =>
  (config.providers as Record<string, { apikeys: unknown[] }>)[name]!.apikeys

const expectIssues = (value: unknown, pattern: RegExp): ConfigError => {
  try {
    load(value)
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).message).toMatch(pattern)
    return error as ConfigError
  }
  throw new Error(`expected ConfigError matching ${pattern}, but the config loaded`)
}

const names = (chain: string) =>
  load(example()).config.chains[chain]!.upstreams.map((upstream) => upstream.name)

describe("proposal §1 example expands to the full form", () => {
  test("Ankr expands to two instances per chain; Blockscout Base is public-only", () => {
    expect(names("ethereum")).toEqual([
      "alchemy-ethereum",
      "ankr-ethereum-aapi",
      "ankr-ethereum-node",
      "blockscout-ethereum",
      "blockscout-ethereum-public",
    ])
    expect(names("base")).toEqual([
      "alchemy-base",
      "ankr-base-aapi",
      "ankr-base-node",
      "blockscout-base-public",
    ])
  })

  test("Alchemy Free tier claims eth_* only — no trace_*/debug_*", () => {
    const loaded = load(example())
    const alchemy = loaded.config.chains.ethereum!.upstreams[0]!
    expect(alchemy.methods).toEqual(["eth_*"])
    expect(alchemy.archive).toBe(true)
    expect(alchemy.url_template).toBe("https://eth-mainnet.g.alchemy.com/v2/{apikey}")
    expect(alchemy.apikeys).toEqual([
      { token: "alchemy-a", label: "a", buckets: [{ capacity: 330, refill_per_second: 330 }] },
      { token: "alchemy-b", label: "b", buckets: [{ capacity: 330, refill_per_second: 330 }] },
    ])
    // Costs follow the provider table, not the full-form example's overrides.
    expect(alchemy.costs).toBeUndefined()
  })

  test("Ankr instances have different bucket identities and endpoints", () => {
    const loaded = load(example())
    const upstreams = loaded.config.chains.ethereum!.upstreams
    const aapi = upstreams.find((entry) => entry.name === "ankr-ethereum-aapi")!
    const node = upstreams.find((entry) => entry.name === "ankr-ethereum-node")!
    expect(aapi.provider).toBe("ankr-aapi")
    expect(aapi.url_template).toBe("https://rpc.ankr.com/multichain/{apikey}")
    expect(aapi.methods).toEqual(["ankr_*"])
    expect(aapi.apikeys[0]!.buckets).toEqual([{ capacity: 1200, refill_per_second: 1200 }])
    expect(node.provider).toBe("ankr-node")
    expect(node.url_template).toBe("https://rpc.ankr.com/eth/{apikey}")
    expect(node.methods).toEqual(["eth_*"])
    expect(node.apikeys[0]!.buckets).toEqual([
      { capacity: 15, refill_per_second: 15 },
      { capacity: 600, refill_per_second: 10 },
    ])
    // Same key, same label in both instances — one token, two identities.
    expect(aapi.apikeys[0]!.label).toBe("a")
    expect(node.apikeys[0]!.label).toBe("a")
  })

  test("Blockscout public instances use the synthetic public key at cost 0", () => {
    const loaded = load(example())
    const pub = loaded.config.chains.base!.upstreams.find(
      (entry) => entry.name === "blockscout-base-public",
    )!
    expect(pub.url_template).toBe("https://base.blockscout.com/api/v2")
    expect(pub.apikeys).toEqual([
      { token: "public", label: "public", buckets: [{ capacity: 180, refill_per_second: 3 }] },
    ])
    expect(pub.costs).toEqual({ "blockscout_*": 0 })
    // No universal instance on Base: the 402 there is deterministic.
    expect(
      loaded.config.chains.base!.upstreams.some((entry) => entry.name === "blockscout-base"),
    ).toBe(false)
    const eth = loaded.config.chains.ethereum!.upstreams.find(
      (entry) => entry.name === "blockscout-ethereum",
    )!
    expect(eth.url_template).toBe("https://api.blockscout.com/1/api/v2")
    expect(eth.apikeys[0]!.token).toBe("blockscout-main")
  })

  test("labels are stable across chains and the shared bucket is really shared", () => {
    const loaded = load(example())
    expect(loaded.shared).toContainEqual(
      expect.objectContaining({ provider: "alchemy", label: "a", chains: ["ethereum", "base"] }),
    )
    const bucketRegistry = new BucketRegistry(() => 0)
    const model = buildModel(
      loaded,
      { bucketRegistry, logger: silentLogger, now: () => 0 },
      buildRegistry(),
    )
    void model
    const state = bucketRegistry.peek("alchemy", "alchemy-a")!
    state.deduct(100, 0)
    expect(bucketRegistry.peek("alchemy", "alchemy-a")!.credits(0)).toEqual([230])
  })
})

describe("simplified-form validation", () => {
  test("unknown provider in providers names the provider and the known ones", () => {
    const config = example()
    ;(config.providers as Record<string, unknown>).nope = { apikeys: ["${ANKR_KEY}"] }
    expectIssues(config, /unknown provider "nope".*alchemy, ankr, blockscout/)
  })

  test("bsctrace has no package yet, so naming it is a clear startup error", () => {
    const config = example()
    ;(config.providers as Record<string, unknown>).bsctrace = {}
    expectIssues(config, /unknown provider "bsctrace"/)
  })

  test("generic has no simplified defaults and must use the full form", () => {
    const config = example()
    ;(config.providers as Record<string, unknown>).generic = { apikeys: ["${ANKR_KEY}"] }
    expectIssues(config, /provider "generic" has no simplified-form defaults; use the full form/)
  })

  test("unknown provider in a chain names the provider and the defined ones", () => {
    const config = example()
    chainUpstreams(config, "ethereum").push("nope")
    expectIssues(config, /unknown provider "nope".*defined in providers: alchemy, ankr, blockscout/)
  })

  test("unsupported provider x chain names the provider, chain, and supported chains", () => {
    const config = example()
    ;(config.chains as Record<string, { upstreams: unknown[] }>).solana = { upstreams: ["alchemy"] }
    expectIssues(
      config,
      /provider "alchemy" does not serve chain "solana" \(supported chains: arbitrum, base, ethereum, polygon\)/,
    )
  })

  test("per-chain buckets override is rejected", () => {
    const config = example()
    chainUpstreams(config, "ethereum")[0] = {
      provider: "alchemy",
      buckets: [{ capacity: 10, refill_per_second: 1 }],
    }
    expectIssues(config, /buckets cannot be overridden per chain/)
  })

  test("a full-form upstream object in a simplified file is rejected", () => {
    const config = example()
    chainUpstreams(config, "ethereum")[0] = {
      name: "alchemy-ethereum",
      provider: "alchemy",
      package: "alchemy",
      url_template: "https://eth-mainnet.g.alchemy.com/v2/{apikey}",
      apikeys: [{ token: "${ALCHEMY_KEY_A}", label: "a", buckets: [{ capacity: 10, refill_per_second: 1 }] }],
      methods: ["eth_*"],
      archive: true,
    }
    expectIssues(config, /full-form upstream objects are not allowed in a simplified config/)
  })

  test("object-form apikeys keep explicit buckets and labels; strings take defaults", () => {
    const config = example()
    providerApikeys(config, "alchemy").splice(0, 2,
      { token: "${ALCHEMY_KEY_A}", label: "primary", buckets: [{ capacity: 100, refill_per_second: 100 }] },
      "${ALCHEMY_KEY_B}",
    )
    const loaded = load(config)
    expect(loaded.config.chains.ethereum!.upstreams[0]!.apikeys).toEqual([
      { token: "alchemy-a", label: "primary", buckets: [{ capacity: 100, refill_per_second: 100 }] },
      { token: "alchemy-b", label: "b", buckets: [{ capacity: 330, refill_per_second: 330 }] },
    ])
  })

  test("duplicate apikey labels in one provider are rejected", () => {
    const config = example()
    providerApikeys(config, "alchemy").splice(0, 2,
      { token: "${ALCHEMY_KEY_A}", label: "a" },
      { token: "${ALCHEMY_KEY_B}", label: "a" },
    )
    expectIssues(config, /apikey label "a" is duplicated in provider "alchemy"/)
  })

  test("explicit buckets on Ankr are rejected: its two instances disagree on shape", () => {
    const config = example()
    providerApikeys(config, "ankr").splice(0, 1,
      { token: "${ANKR_KEY}", buckets: [{ capacity: 500, refill_per_second: 500 }] },
    )
    expectIssues(config, /expands to instances with different bucket shapes/)
  })

  test("partial overrides apply to single-instance providers", () => {
    const config = example()
    chainUpstreams(config, "base")[0] = {
      provider: "alchemy",
      archive: false,
      costs: { eth_call: 5 },
    }
    const loaded = load(config)
    const base = loaded.config.chains.base!.upstreams[0]!
    expect(base.archive).toBe(false)
    expect(base.costs).toEqual({ eth_call: 5 })
    expect(base.methods).toEqual(["eth_*"])
    expect(base.url_template).toBe("https://base-mainnet.g.alchemy.com/v2/{apikey}")
  })

  test("methods/archive/url_template overrides are rejected on multi-instance providers", () => {
    const config = example()
    chainUpstreams(config, "ethereum")[1] = {
      provider: "ankr",
      methods: ["eth_*"],
    }
    expectIssues(config, /expands to 2 instances.*methods, archive and url_template cannot be overridden/)
  })
})

describe("keyless providers (via a stub defaults index)", () => {
  const fakeIndex = (defaults: Record<string, ProviderDefaults>): DefaultsIndex => ({
    defaults: (name) => defaults[name],
    defaultNames: () => Object.keys(defaults),
    names: () => [...Object.keys(defaults), "generic"],
  })

  const keylessDefaults: ProviderDefaults = {
    package: "fake-keyless",
    keyless: true,
    chains: {
      bsc: [
        {
          suffix: "",
          provider: "fake-keyless",
          url_template: "https://example.invalid/api",
          methods: ["fake_*"],
          archive: false,
          buckets: [{ capacity: 60, refill_per_second: 5 }],
        },
      ],
    },
  }

  const raw = (providers: unknown) => ({
    server: { auth: { keys: [{ token: "client", label: "main" }] } },
    providers,
    chains: { bsc: { upstreams: ["fake-keyless"] } },
  })

  test("a keyless provider expands with the synthetic public key", () => {
    const result = expandSimpleConfig(raw({ "fake-keyless": null }), fakeIndex({ "fake-keyless": keylessDefaults }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const chains = (result.value as { chains: Record<string, { upstreams: { name: string; apikeys: unknown[] }[] }> }).chains
    expect(chains.bsc!.upstreams[0]!.name).toBe("fake-keyless-bsc")
    expect(chains.bsc!.upstreams[0]!.apikeys).toEqual([
      { token: "public", label: "public", buckets: [{ capacity: 60, refill_per_second: 5 }] },
    ])
  })

  test("a keyless provider given apikeys is rejected", () => {
    const result = expandSimpleConfig(
      raw({ "fake-keyless": { apikeys: ["some-key"] } }),
      fakeIndex({ "fake-keyless": keylessDefaults }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]!.message).toMatch(/provider "fake-keyless" takes no apikeys/)
  })
})

describe("kiseki.simple.yaml (the shipped minimal example)", () => {
  const simplePath = join(import.meta.dir, "..", "..", "..", "kiseki.simple.yaml")
  const simpleText = readFileSync(simplePath, "utf8")

  test("validates cleanly and expands to the proposal §1 instances", () => {
    const loaded = loadConfigText(simpleText, { env, registry: buildRegistry() })
    expect(Object.keys(loaded.config.chains).sort()).toEqual(["base", "ethereum"])
    expect(
      loaded.config.chains.ethereum!.upstreams.map((upstream) => upstream.name),
    ).toEqual([
      "alchemy-ethereum",
      "ankr-ethereum-aapi",
      "ankr-ethereum-node",
      "blockscout-ethereum",
      "blockscout-ethereum-public",
    ])
    expect(loaded.config.chains.base!.upstreams.map((upstream) => upstream.name)).toEqual([
      "alchemy-base",
      "ankr-base-aapi",
      "ankr-base-node",
      "blockscout-base-public",
    ])
  })

  test("builds adapters through the composition root", () => {
    const loaded = loadConfigText(simpleText, { env, registry: buildRegistry() })
    const model = buildModel(
      loaded,
      { bucketRegistry: new BucketRegistry(() => 0), logger: silentLogger, now: () => 0 },
      buildRegistry(),
    )
    expect(model.upstreams.get("ethereum")![0]!.adapter.capability()).toEqual({
      methods: ["eth_*"],
      archive: true,
    })
  })
})

describe("--expand", () => {
  test("parseArgs recognises --expand", () => {
    expect(parseArgs(["--expand"], {}).expand).toBe(true)
    expect(parseArgs(["--check"], {}).expand).toBe(false)
  })

  test("formatExpandedConfig shows instances and buckets but never a token", () => {
    // Tokens that share no substring with any instance name, so the
    // negative assertions below actually test redaction.
    const secretEnv = {
      KISEKI_KEY_MAIN: "sekrit-client",
      ALCHEMY_KEY_A: "sekrit-one",
      ALCHEMY_KEY_B: "sekrit-two",
      ANKR_KEY: "sekrit-three",
      BLOCKSCOUT_API_KEY: "sekrit-four",
    }
    const loaded = loadConfigText(JSON.stringify(example()), { env: secretEnv, registry: buildRegistry() })
    const printed = formatExpandedConfig(loaded.config)
    expect(printed).toContain("ankr-ethereum-aapi")
    expect(printed).toContain("https://base.blockscout.com/api/v2")
    expect(printed).toContain("capacity: 330")
    for (const secret of Object.values(secretEnv)) {
      expect(printed).not.toContain(secret)
    }
    expect(printed).toContain("<redacted>")
  })

  test("main --expand prints the expansion and exits 0", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const dir = mkdtempSync(join(tmpdir(), "kiseki-expand-"))
    const path = join(dir, "kiseki.yaml")
    writeFileSync(path, JSON.stringify(example()))
    const writes: string[] = []
    const originalWrite = process.stdout.write
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    }) as typeof process.stdout.write
    try {
      const code = await main(["--expand", "--config", path], env)
      expect(code).toBe(0)
      const printed = writes.join("")
      expect(printed).toContain("blockscout-base-public")
      expect(printed).not.toContain("alchemy-a")
    } finally {
      process.stdout.write = originalWrite
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
