/**
 * Gateway config loader — the ONLY place that imports provider packages.
 *
 * Config ownership B: each provider owns its own Config, so this loader
 * never validates a provider's slice itself. It only:
 *   1. parses the YAML file,
 *   2. interpolates `${VAR}` from the environment (missing variable = fatal),
 *   3. validates the gateway-owned shape (server, blocked methods, the
 *      plugin list), and
 *   4. installs each plugin with `ctx.use(component, config)`, letting the
 *      provider's own Config schema and the engine registry enforce the rest.
 *
 * Secret handling lives here and nowhere else: tokens are collected for
 * redaction, and `redactConfig` replaces every token value with
 * "[redacted]" before anything is printed or logged.
 */

import { readFile } from "node:fs/promises"
import type { Context } from "cordis"
import { parse } from "yaml"
import { z } from "zod"
import { AlchemyProvider } from "@kiseki/alchemy"
import { AnkrProvider } from "@kiseki/ankr"
import { BlockscoutProvider } from "@kiseki/blockscout"
import { BsctraceProvider } from "@kiseki/bsctrace"
import { ChainnodesProvider } from "@kiseki/chainnodes"
import { DrpcProvider } from "@kiseki/drpc"
import { GenericProvider } from "@kiseki/generic"
import { InfuraProvider } from "@kiseki/infura"
import { NodeflareProvider } from "@kiseki/nodeflare"
import { TatumProvider } from "@kiseki/tatum"
import { ValidationcloudProvider } from "@kiseki/validationcloud"

const PluginEntrySchema = z.object({
  package: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
})

const GatewayConfigSchema = z.object({
  server: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().positive().default(8181),
    auth: z
      .object({
        methods: z.array(z.enum(["path"])).default(["path"]),
        keys: z
          .array(z.object({ label: z.string().min(1), token: z.string().min(1) }))
          .default([]),
      })
      .default({ methods: ["path"], keys: [] }),
  }).default({
    host: "127.0.0.1",
    port: 8181,
    auth: { methods: ["path"], keys: [] },
  }),
  blocked_methods: z.array(z.string()).default([]),
  plugins: z.array(PluginEntrySchema).default([]),
})

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>

/** The one map from package name to Cordis component. Nothing else imports providers. */
export const PLUGIN_COMPONENTS = {
  "@kiseki/alchemy": AlchemyProvider,
  "@kiseki/ankr": AnkrProvider,
  "@kiseki/blockscout": BlockscoutProvider,
  "@kiseki/bsctrace": BsctraceProvider,
  "@kiseki/chainnodes": ChainnodesProvider,
  "@kiseki/drpc": DrpcProvider,
  "@kiseki/generic": GenericProvider,
  "@kiseki/infura": InfuraProvider,
  "@kiseki/nodeflare": NodeflareProvider,
  "@kiseki/tatum": TatumProvider,
  "@kiseki/validationcloud": ValidationcloudProvider,
} as const

export type PluginPackageName = keyof typeof PLUGIN_COMPONENTS

export function interpolate(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const found = process.env[name]
      if (found === undefined) throw new Error(`config: missing environment variable ${name}`)
      return found
    })
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, interpolate(item)]),
    )
  }
  return value
}

/** Collect every secret value in a parsed config (apikeys + client keys). */
export function collectTokens(config: GatewayConfig): string[] {
  const tokens: string[] = []
  for (const key of config.server.auth.keys) tokens.push(key.token)
  for (const plugin of config.plugins) {
    const apikeys = (plugin.config as { apikeys?: unknown }).apikeys
    if (Array.isArray(apikeys)) {
      for (const token of apikeys) if (typeof token === "string") tokens.push(token)
    } else if (typeof apikeys === "object" && apikeys !== null) {
      // A per-chain key map: each value is one chain's token.
      for (const token of Object.values(apikeys as Record<string, unknown>)) {
        if (typeof token === "string") tokens.push(token)
      }
    }
  }
  return tokens
}

/** Deep-copy `value` with every token replaced by "[redacted]". */
export function redactTokens(value: unknown, tokens: readonly string[]): unknown {
  if (typeof value === "string") {
    return tokens.includes(value) ? "[redacted]" : value
  }
  if (Array.isArray(value)) return value.map((item) => redactTokens(item, tokens))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactTokens(item, tokens)]),
    )
  }
  return value
}

export async function loadConfig(path: string): Promise<GatewayConfig> {
  const raw = await readFile(path, "utf8")
  const parsed = parse(raw)
  const interpolated = interpolate(parsed)
  return GatewayConfigSchema.parse(interpolated)
}

export async function installPlugins(ctx: Context, config: GatewayConfig): Promise<void> {
  for (const plugin of config.plugins) {
    const component = (PLUGIN_COMPONENTS as Record<string, unknown>)[plugin.package]
    if (component === undefined) {
      throw new Error(`config: unknown plugin package ${JSON.stringify(plugin.package)}`)
    }
    // The provider's own Config schema validates its slice; a bad slice
    // fails this fiber instead of starting a half-configured gateway.
    await ctx.use(component as never, plugin.config as never)
  }
}
