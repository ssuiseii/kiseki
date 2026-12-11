/**
 * `@kiseki/generic` — config-driven fallback provider.
 *
 * No cost table, no capability signature, no defaults: everything comes
 * from its Config (url_template, methods, archive depths, buckets, and
 * the `eth_getLogs` limits below). It still registers with the engine
 * registry, so the global rules apply to it too.
 *
 * `url_template` placeholders: `{apikey}` is replaced with the key when
 * a request is sent; `{chain}` is replaced with the Kiseki chain name
 * when the instance is registered (one instance per chain in `chains`),
 * so one config block can serve per-chain hosts. A template without
 * `{chain}` works unchanged: every chain shares the same URL.
 *
 * Archive depths: a number is at most that many blocks back from head,
 * `"full"` is genesis, `null`/absent is unknown — never treated as a
 * measured window. An unknown depth is trusted only for recent ranges;
 * old history is never routed there until the operator declares a depth.
 *
 * `eth_getLogs` limits (`max_block_range`, `max_results`) are declared
 * when the operator knows them; with neither set, no limit profile is
 * declared and the planner chunks conservatively. Buckets (`buckets`)
 * default to one bucket of 100 credits refilling at 10 per second when
 * absent.
 *
 * Chunked `eth_getLogs` needs the chain head, which is fetched by
 * sending `eth_blockNumber` to a provider chosen for its `eth_getLogs`
 * coverage. The pool posts that call without checking the declared
 * method list, so listing (or not listing) `eth_blockNumber` in
 * `methods` does not gate the head fetch: what matters is whether the
 * endpoint behind this instance actually answers `eth_blockNumber`. An
 * endpoint that answers "method not found" is skipped for the next
 * candidate; when no provider on the chain serves it, every chunked
 * `eth_getLogs` on that chain fails with -32006 ("no healthy
 * provider"). Requests with a `safe`, `finalized`, or `pending` tag
 * bypass chunking and never need the head. List `eth_blockNumber` in
 * `methods` when the endpoint serves it, so direct client calls route
 * here too and the declaration stays honest.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type BucketSpec,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { GENERIC_COSTS } from "./costs.js"
import { genericLimits } from "./limits.js"
import { matchGenericCapability } from "./errors.js"

const depthSchema = z
  .union([z.literal("full"), z.number().int().nonnegative(), z.null()])
  .optional()

/**
 * A configured depth to the engine's archive depth: `"full"` is genesis,
 * a number is a sliding window back from head, `null`/absent stays
 * unknown. Unknown is never silently upgraded to a measured-looking
 * window: the engine treats it as recent-only, and old history is
 * never routed there until the operator declares a real depth.
 */
export const toDepth = (value: "full" | number | null | undefined): number | null => {
  if (value === "full") return Number.POSITIVE_INFINITY
  if (typeof value === "number") return value
  return null
}

const bucketSchema = z.object({
  capacity: z.number().int().positive(),
  refill_per_second: z.number().int().positive(),
})

/** The bucket every apikey gets when the config declares none. */
const DEFAULT_BUCKETS: BucketSpec[] = [{ capacity: 100, refill_per_second: 10 }]

export const Config = z.object({
  apikeys: z.array(z.string().min(1)).min(1),
  chains: z.array(z.string().min(1)).min(1),
  url_template: z.string().min(1),
  methods: z.array(z.string().min(1)).min(1),
  excluded_methods: z.array(z.string().min(1)).optional(),
  logs_depth: depthSchema,
  state_depth: depthSchema,
  /** Inclusive maximum block span of one `eth_getLogs` call, when known. */
  max_block_range: z.number().int().positive().nullable().optional(),
  /** Maximum results of one `eth_getLogs` call, when known. */
  max_results: z.number().int().positive().nullable().optional(),
  /** Rate-limit buckets for every apikey; the default is one 100/10 bucket. */
  buckets: z.array(bucketSchema).min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

/**
 * One chain's instance config from the shared provider config. Pure so
 * the mapping (chain substitution, bucket default, depth mapping) is
 * testable without a running engine: `{chain}` is substituted here,
 * `{apikey}` is left for the pool, which substitutes it per key.
 */
export const genericInstanceConfig = (config: Config, chain: string): ProviderInstanceConfig => ({
  name: `generic-${chain}`,
  provider: "generic",
  package: "@kiseki/generic",
  url_template: config.url_template.replaceAll("{chain}", chain),
  apikeys: config.apikeys.map((token, index) => ({
    token,
    label: `generic-${String.fromCharCode(97 + index)}`,
    buckets: config.buckets ?? DEFAULT_BUCKETS,
  })),
  methods: config.methods,
  ...(config.excluded_methods === undefined
    ? {}
    : { excludedMethods: config.excluded_methods }),
  logsDepth: toDepth(config.logs_depth),
  stateDepth: toDepth(config.state_depth),
  ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
})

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
    const limits = genericLimits({
      maxBlockRange: config.max_block_range ?? null,
      maxResults: config.max_results ?? null,
      logsDepth: toDepth(config.logs_depth),
      stateDepth: toDepth(config.state_depth),
    })
    const registered: string[] = []
    for (const chain of config.chains) {
      const instanceName = `generic-${chain}`
      const cfg = genericInstanceConfig(config, chain)
      const adapter = createPoolAdapter(cfg, deps, {
        costs: GENERIC_COSTS,
        matchCapability: matchGenericCapability,
        limits,
      })
      engine.registerAdapter(instanceName, adapter)
      engine.registry.register({
        name: instanceName,
        provider: "generic",
        packageName: "@kiseki/generic",
        chains: [chain],
        methods: config.methods,
        ...(config.excluded_methods === undefined
          ? {}
          : { excludedMethods: config.excluded_methods }),
        logsDepth: toDepth(config.logs_depth),
        stateDepth: toDepth(config.state_depth),
        limits,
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
