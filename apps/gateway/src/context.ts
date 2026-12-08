/**
 * Gateway context: the Cordis root for one Kiseki process.
 *
 * Install order matters: filesystem services first (HMR requires `std:fs`),
 * then HMR (watch disabled unless `--watch` is passed — installing it is
 * what makes `node --expose-internals` meaningful), then the engine service
 * that owns buckets and the provider registry.
 */

import { Context } from "cordis"
import Fs from "@cordisjs/fs"
import NodeFs from "@cordisjs/fs-node"
import Hmr from "@cordisjs/hmr"
import { pathToFileURL } from "node:url"
import { KisekiEngine } from "@kiseki/engine"

export type GatewayContext = {
  ctx: Context
  engine: KisekiEngine
}

export async function createContext(options: {
  blockedMethods?: string[]
  watch?: boolean
} = {}): Promise<GatewayContext> {
  const ctx = new Context()
  await ctx.use(Fs, { baseUrl: pathToFileURL(`${process.cwd()}/`).href })
  await ctx.use(NodeFs)
  try {
    await ctx.use(Hmr, {
      watch: { enabled: options.watch ?? false, files: ["."], debounce: 100 },
    })
  } catch (error) {
    // HMR needs Node loader internals (--expose-internals). Without them the
    // gateway still runs; only in-place code reload is unavailable.
    ctx.logger.warn(`HMR unavailable, continuing without it: ${String(error)}`)
  }
  const fiber = await ctx.use(KisekiEngine, {
    blockedMethods: options.blockedMethods ?? [],
  })
  const engine = fiber as unknown as KisekiEngine
  return { ctx, engine }
}
