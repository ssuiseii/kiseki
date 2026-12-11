/**
 * `@kiseki/blockscout` — Cordis component for the blockscout provider.
 *
 * Config ownership B: this package owns its own Config (apikeys, chains).
 * It never imports another provider and never sees gateway config. On
 * activation it builds one pool adapter per chain instance from its own
 * `defaults` and registers each instance with the engine registry, which
 * enforces the global rules (label uniqueness, bucket identity, blocked
 * methods). On dispose it unregisters them; quota state lives in the
 * engine service, so it survives the swap.
 *
 * The `kiseki_*` translation table from the Bun repo is ported in
 * `./translate.ts` and wired into the pool adapter below.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { BLOCKSCOUT_COSTS } from "./costs.js"
import { BLOCKSCOUT_LIMITS } from "./limits.js"
import { BLOCKSCOUT_TRANSLATIONS, headersFor } from "./translate.js"
import { defaults } from "./defaults.js"
import { matchBlockscoutCapability } from "./errors.js"

export const Config = z.object({
  /** Apikeys for this provider. Empty only for keyless providers. */
  apikeys: z.array(z.string().min(1)).default([]),
  /** Kiseki chain names this instance serves. */
  chains: z.array(z.string().min(1)).min(1),
  /** Per-instance timeout override (ms). */
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

const KEYLESS = false

export const BlockscoutProvider = {
  name: "blockscout",
  Config,
  inject: ["kiseki:engine"] as const,
  apply(ctx: import("cordis").Context, config: Config) {
    const engine = ctx["kiseki:engine"]
    if (!KEYLESS && config.apikeys.length === 0) {
      throw new Error("provider blockscout: apikeys must not be empty")
    }
    const deps: CoreDeps = {
      bucketRegistry: engine.buckets,
      logger: engine.logger,
      now: () => Date.now(),
    }
    const registered: string[] = []
    for (const chain of config.chains) {
      const instances = defaults.chains[chain]
      if (instances === undefined) {
        throw new Error(`provider blockscout: chain not served in defaults: ${chain}`)
      }
      for (const instance of instances) {
        const instanceName = instance.suffix === "" ? `blockscout-${chain}` : `blockscout-${chain}-${instance.suffix}`
        const cfg: ProviderInstanceConfig = {
          name: instanceName,
          provider: instance.provider,
          package: "@kiseki/blockscout",
          url_template: instance.url_template,
          apikeys: instance.publicKey
            ? [{ token: "public", label: `${instance.provider}-public`, buckets: instance.buckets }]
            : config.apikeys.map((token, index) => ({
                token,
                label: `${instance.provider}-${String.fromCharCode(97 + index)}`,
                buckets: instance.buckets,
              })),
          methods: instance.methods,
          ...(instance.excludedMethods === undefined ? {} : { excludedMethods: instance.excludedMethods }),
          logsDepth: instance.logsDepth,
          stateDepth: instance.stateDepth,
          ...(instance.costs === undefined ? {} : { costs: instance.costs }),
          ...(instance.counts_batch_as_one_request === undefined
            ? {}
            : { counts_batch_as_one_request: instance.counts_batch_as_one_request }),
          ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
        }
        const adapter = createPoolAdapter(cfg, deps, {
          costs: BLOCKSCOUT_COSTS,
          matchCapability: matchBlockscoutCapability,
          limits: BLOCKSCOUT_LIMITS,
          translations: BLOCKSCOUT_TRANSLATIONS,
          headers: headersFor(cfg.url_template),
        })
        engine.registerAdapter(instanceName, adapter)
        engine.registry.register({
          name: instanceName,
          provider: instance.provider,
          packageName: "@kiseki/blockscout",
          chains: [chain],
          methods: instance.methods,
          ...(instance.excludedMethods === undefined ? {} : { excludedMethods: instance.excludedMethods }),
          logsDepth: instance.logsDepth,
          stateDepth: instance.stateDepth,
          limits: BLOCKSCOUT_LIMITS,
          apikeys: cfg.apikeys.map((key) => ({
            label: key.label,
            identityDigest: createHash("sha256")
              .update(`${instance.provider}:${key.token}`)
              .digest("hex"),
          })),
        })
        registered.push(instanceName)
      }
    }
    // Disposer: unregister on plugin removal. Quota/buckets stay in the
    // engine service and are NOT reset by this.
    return () => {
      for (const instanceName of registered) {
        engine.unregisterAdapter(instanceName)
        engine.registry.unregister(instanceName)
      }
    }
  },
}
