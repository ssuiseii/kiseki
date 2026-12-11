import { describe, expect, test } from "vitest"
import { collectTokens, interpolate, loadConfig, redactTokens, type GatewayConfig } from "../src/config"

describe("gateway loader", () => {
  test("interpolates ${VAR} and throws on a missing variable", () => {
    process.env["KISEKI_TEST_KEY"] = "secret-1"
    expect(interpolate({ token: "${KISEKI_TEST_KEY}" })).toEqual({ token: "secret-1" })
    expect(() => interpolate("${KISEKI_TEST_MISSING}")).toThrow(/missing environment variable/)
    delete process.env["KISEKI_TEST_KEY"]
  })

  test("redacts every token and leaves everything else untouched", () => {
    const config = {
      server: { auth: { keys: [{ label: "local", token: "client-secret" }] } },
      plugins: [{ package: "@kiseki/ankr", config: { apikeys: ["ankr-secret"] } }],
    } as unknown as GatewayConfig
    const tokens = collectTokens(config)
    expect(tokens).toEqual(["client-secret", "ankr-secret"])
    const redacted = redactTokens(config, tokens) as typeof config
    expect(JSON.stringify(redacted)).not.toContain("secret")
    expect(JSON.stringify(redacted)).toContain("[redacted]")
    expect(redacted.server.auth.keys[0]?.label).toBe("local")
  })

  test("redacts tokens in a per-chain apikeys map", () => {
    const config = {
      server: { auth: { keys: [] } },
      plugins: [
        {
          package: "@kiseki/validationcloud",
          config: {
            account: "team-a",
            apikeys: { ethereum: "vc-eth-secret", bsc: "vc-bsc-secret" },
          },
        },
      ],
    } as unknown as GatewayConfig
    const tokens = collectTokens(config)
    expect(tokens).toEqual(["vc-eth-secret", "vc-bsc-secret"])
    const redacted = redactTokens(config, tokens) as typeof config
    expect(JSON.stringify(redacted)).not.toContain("secret")
    expect(JSON.stringify(redacted)).toContain("[redacted]")
    const apikeys = (
      redacted.plugins[0]?.config as { apikeys: Record<string, string> }
    ).apikeys
    expect(apikeys).toEqual({ ethereum: "[redacted]", bsc: "[redacted]" })
  })

  test("rejects an unknown plugin package at load time", async () => {
    const { writeFile, mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const dir = await mkdtemp(join(tmpdir(), "kiseki-test-"))
    const path = join(dir, "kiseki.yaml")
    await writeFile(
      path,
      [
        "server:",
        "  host: '127.0.0.1'",
        "  port: 8545",
        "plugins:",
        "  - package: '@kiseki/nope'",
        "    config: {}",
        "",
      ].join("\n"),
    )
    const config = await loadConfig(path)
    expect(config.plugins[0]?.package).toBe("@kiseki/nope")
    const { Context } = await import("cordis")
    const { installPlugins } = await import("../src/config")
    await expect(installPlugins(new Context(), config)).rejects.toThrow(/unknown plugin package/)
  })
})
