/**
 * KisekiEngine — the Cordis service that owns the engine's shared state.
 *
 * The BucketRegistry and the ProviderRegistry live here, on the root
 * context, NOT inside any provider plugin. A provider that is disposed and
 * re-added therefore keeps its quota, cooldowns, and label registrations:
 * hot-swap never resets a key's state. Providers reach this service through
 * `inject: ["kiseki:engine"]`.
 */

import { Context, Service } from "cordis"
import { BucketRegistry } from "./bucket.js"
import { ProviderRegistry } from "./provider-registry.js"
import type { ProviderAdapter } from "./adapter.js"
import type { Logger } from "./types/logger.js"

export type EngineConfig = {
  /** Method patterns no provider may claim (from gateway config). */
  blockedMethods?: string[]
}

const consoleLogger: Logger = {
  debug(message, fields) {
    if (process.env["KISEKI_DEBUG"] === "1") console.debug(JSON.stringify({ level: "debug", message, ...fields }))
  },
  info(message, fields) {
    console.info(JSON.stringify({ level: "info", message, ...fields }))
  },
  warn(message, fields) {
    console.warn(JSON.stringify({ level: "warn", message, ...fields }))
  },
  error(message, fields) {
    console.error(JSON.stringify({ level: "error", message, ...fields }))
  },
}

export class KisekiEngine extends Service {
  readonly registry: ProviderRegistry
  readonly buckets: BucketRegistry
  readonly logger: Logger
  /** Live adapters by instance name. Providers register here on apply and
   * remove here on dispose; the registry above holds only metadata. */
  readonly adapters = new Map<string, ProviderAdapter>()

  constructor(ctx: Context, config: EngineConfig = {}) {
    super(ctx, "kiseki:engine")
    this.registry = new ProviderRegistry(config.blockedMethods ?? [])
    this.buckets = new BucketRegistry()
    this.logger = consoleLogger
  }

  registerAdapter(instanceName: string, adapter: ProviderAdapter): void {
    if (this.adapters.has(instanceName)) {
      throw new Error(`adapter already registered: ${instanceName}`)
    }
    this.adapters.set(instanceName, adapter)
  }

  unregisterAdapter(instanceName: string): boolean {
    return this.adapters.delete(instanceName)
  }

  adapter(instanceName: string): ProviderAdapter | undefined {
    return this.adapters.get(instanceName)
  }
}

declare module "cordis" {
  interface Context {
    "kiseki:engine": KisekiEngine
  }
}
