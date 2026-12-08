#!/usr/bin/env node
/**
 * kiseki gateway CLI (Node only — run with `node --expose-internals` so
 * Cordis HMR can use the Node loader internals; without the flag the
 * gateway still starts, HMR is just unavailable).
 *
 *   kiseki --config kiseki.yaml [--port 8181] [--host 127.0.0.1] [--watch]
 *   kiseki --expand --config kiseki.yaml   print the redacted config, exit
 *   kiseki --help
 */

import { serve } from "@hono/node-server"
import { createContext } from "./context.js"
import { collectTokens, installPlugins, loadConfig, redactTokens } from "./config.js"
import { createApp } from "./server.js"

const VERSION = "0.1.0"

function usage(): string {
  return [
    "kiseki gateway 0.1.0 (Cordis + Node.js scaffold)",
    "",
    "Usage: kiseki [--config <path>] [--port <n>] [--host <addr>] [--watch] [--expand] [--help]",
    "",
    "  --config <path>  YAML config file (default: kiseki.yaml)",
    "  --port <n>       listen port (default: from config, 8181)",
    "  --host <addr>    listen host (default: from config, 127.0.0.1)",
    "  --watch          enable Cordis HMR file watching (needs --expose-internals)",
    "  --expand         print the config with tokens redacted and exit",
    "  --help           print this help and exit",
  ].join("\n")
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let configPath = "kiseki.yaml"
  let port: number | undefined
  let host: string | undefined
  let watch = false
  let expand = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      console.log(usage())
      return 0
    }
    if (arg === "--version") {
      console.log(VERSION)
      return 0
    }
    if (arg === "--config") configPath = argv[++i] ?? configPath
    else if (arg === "--port") port = Number(argv[++i])
    else if (arg === "--host") host = argv[++i]
    else if (arg === "--watch") watch = true
    else if (arg === "--expand") expand = true
    else {
      console.error(`unknown argument: ${arg}\n${usage()}`)
      return 2
    }
  }

  const config = await loadConfig(configPath)
  if (expand) {
    console.log(JSON.stringify(redactTokens(config, collectTokens(config)), null, 2))
    return 0
  }

  const { ctx, engine } = await createContext({
    blockedMethods: config.blocked_methods,
    watch,
  })
  await installPlugins(ctx, config)

  const app = createApp(engine, config)
  const listenHost = host ?? config.server.host
  const listenPort = port ?? config.server.port
  const server = serve({ fetch: app.fetch, hostname: listenHost, port: listenPort })
  engine.logger.info("kiseki gateway listening", {
    host: listenHost,
    port: listenPort,
    providers: engine.registry.names(),
  })
  void server
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
