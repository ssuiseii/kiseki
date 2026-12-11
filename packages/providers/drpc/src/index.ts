/**
 * `@kiseki/drpc` — Cordis component for the dRPC provider.
 *
 * Config ownership B: this package owns its own Config (apikeys, chains).
 * It never imports another provider and never sees gateway config. On
 * activation it builds one pool adapter per chain instance from its own
 * `defaults` and registers each instance with the engine registry, which
 * enforces the global rules (label uniqueness, bucket identity, blocked
 * methods). On dispose it unregisters them; quota state lives in the
 * engine service, so it survives the swap.
 *
 * dRPC serves standard EVM JSON-RPC methods; it has no `kiseki_*`
 * translation table, so none exists here — like Alchemy, this is a
 * node-only provider.
 *
 * The one difference from Alchemy: the `eth_getLogs` limit profile is
 * per-instance, because archive depth is per-chain (Ethereum/Optimism
 * full, BSC 10k) — see `limits.ts`.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { DRPC_CU } from "./costs.js"
import { defaults } from "./defaults.js"
import { matchDrpcCapability } from "./errors.js"
import { drpcLimits } from "./limits.js"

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

export const DrpcProvider = {
  name: "drpc",
  Config,
  inject: ["kiseki:engine"] as const,
  apply(ctx: import("cordis").Context, config: Config) {
    const engine = ctx["kiseki:engine"]
    if (!KEYLESS && config.apikeys.length === 0) {
      throw new Error("provider drpc: apikeys must not be empty")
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
        throw new Error(`provider drpc: chain not served in defaults: ${chain}`)
      }
      for (const instance of instances) {
        const instanceName = instance.suffix === "" ? `drpc-${chain}` : `drpc-${chain}-${instance.suffix}`
        const limits = drpcLimits({ logsDepth: instance.logsDepth, stateDepth: instance.stateDepth })
        const cfg: ProviderInstanceConfig = {
          name: instanceName,
          provider: instance.provider,
          package: "@kiseki/drpc",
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
          costs: DRPC_CU,
          matchCapability: matchDrpcCapability,
          limits,
        })
        engine.registerAdapter(instanceName, adapter)
        engine.registry.register({
          name: instanceName,
          provider: instance.provider,
          packageName: "@kiseki/drpc",
          chains: [chain],
          methods: instance.methods,
          ...(instance.excludedMethods === undefined ? {} : { excludedMethods: instance.excludedMethods }),
          logsDepth: instance.logsDepth,
          stateDepth: instance.stateDepth,
          limits,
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
