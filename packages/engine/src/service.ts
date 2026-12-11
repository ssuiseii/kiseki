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
import { RuntimeNotes } from "./capsig.js"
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
  /**
   * Runtime capability notes, owned here. A mismatch the pool proves
   * at runtime (an upstream that claimed a method or archive depth it
   * does not have) is recorded when an attempt returns it, so the
   * next request skips that instance instead of re-learning the
   * mismatch. Only capability mismatches are recorded — transient
   * errors (rate limits, 5xx, timeouts) never are. Notes are
   * per-process and never persisted; they are dropped for an instance
   * when it is unregistered (see `unregisterAdapter`).
   */
  readonly notes = new RuntimeNotes()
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
    // The attempt is wrapped, not replaced: the wrapper delegates
    // every read to the registered adapter and only observes the
    // outcome. A mismatch the pool proved — carried by the outcome as
    // an unsupported item with its method and capability dimension —
    // is recorded in the notes. This is the choke point that sees
    // every attempt, whichever pool built the adapter, so capability
    // learning works without each provider package wiring its own
    // observer. A per-instance observer supplied by the provider
    // still works alongside this: recording the same note twice is a
    // no-op, because notes are sets.
    const notes = this.notes
    const wrapped: ProviderAdapter = {
      name: adapter.name,
      provider: adapter.provider,
      capability: () => adapter.capability(),
      limits: () => adapter.limits(),
      weight: () => adapter.weight(),
      earliestReadyAt: () => adapter.earliestReadyAt(),
      misconfigured: () => adapter.misconfigured(),
      attempt: async (group, ctx) => {
        const outcome = await adapter.attempt(group, ctx)
        const unsupported =
          outcome.kind === "unsupported"
            ? outcome.items
            : outcome.kind === "success"
              ? (outcome.unsupportedItems ?? [])
              : []
        for (const item of unsupported) notes.note(instanceName, item.cap, item.method)
        return outcome
      },
    }
    this.adapters.set(instanceName, wrapped)
  }

  unregisterAdapter(instanceName: string): boolean {
    // A removed instance may be re-added with a different
    // configuration, so its runtime notes go with it (see
    // `RuntimeNotes.clearInstance`): the new configuration must not
    // stay blocked by proof about the old one. Quota and bucket state
    // are deliberately NOT reset here — only capability notes are.
    this.notes.clearInstance(instanceName)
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
