/**
 * `@kiseki/generic` — config-driven fallback provider.
 *
 * No cost table, no capability signature, no defaults: everything comes
 * from its Config (url_template, methods, archive, buckets). It still
 * registers with the engine registry, so the global rules apply to it too.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { GENERIC_COSTS } from "./costs.js"
import { GENERIC_LIMITS } from "./limits.js"
import { matchGenericCapability } from "./errors.js"

export const Config = z.object({
  apikeys: z.array(z.string().min(1)).min(1),
  chains: z.array(z.string().min(1)).min(1),
  url_template: z.string().min(1),
  methods: z.array(z.string().min(1)).min(1),
  archive: z.boolean().default(false),
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

export const GenericProvider = {
  name: "generic",
  Config,
  inject: ["kiseki:engine"] as const,
  apply(ctx: import("cordis").Context, config: Config) {
    const engine = ctx["kiseki:engine"]
    const deps: CoreDeps = {
      bucketRegistry: engine.buckets,
      logger: engine.logger,
      now: () => Date.now(),
    }
    const registered: string[] = []
    for (const chain of config.chains) {
      const instanceName = `generic-${chain}`
      const cfg: ProviderInstanceConfig = {
        name: instanceName,
        provider: "generic",
        package: "@kiseki/generic",
        url_template: config.url_template,
        apikeys: config.apikeys.map((token, index) => ({
          token,
          label: `generic-${String.fromCharCode(97 + index)}`,
          buckets: [{ capacity: 100, refill_per_second: 10 }],
        })),
        methods: config.methods,
        archive: config.archive,
        ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
      }
      const adapter = createPoolAdapter(cfg, deps, {
        costs: GENERIC_COSTS,
        matchCapability: matchGenericCapability,
        limits: GENERIC_LIMITS,
      })
      engine.registerAdapter(instanceName, adapter)
      engine.registry.register({
        name: instanceName,
        provider: "generic",
        packageName: "@kiseki/generic",
        chains: [chain],
        methods: config.methods,
        archive: config.archive,
        limits: GENERIC_LIMITS,
        apikeys: cfg.apikeys.map((key) => ({
          label: key.label,
          identityDigest: createHash("sha256").update(`generic:${key.token}`).digest("hex"),
        })),
      })
      registered.push(instanceName)
    }
    return () => {
      for (const instanceName of registered) {
        engine.unregisterAdapter(instanceName)
        engine.registry.unregister(instanceName)
      }
    }
  },
}
