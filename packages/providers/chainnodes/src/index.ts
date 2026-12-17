/**
 * `@kiseki/chainnodes` — Cordis component for the Chainnodes provider.
 *
 * Config ownership B: this package owns its own Config and never
 * imports another provider and never sees gateway config. On
 * activation it builds one pool adapter per chain instance from
 * its own `defaults` and registers each instance with the engine
 * registry, which enforces the global rules (label uniqueness,
 * bucket identity, blocked methods). On dispose it unregisters
 * them; quota state lives in the engine service, so it survives
 * the swap.
 *
 * One account key serves every chain (the key travels in the URL
 * path; the chain is chosen by host), so the config takes a plain
 * key list, reused per chain:
 *
 * ```yaml
 * plugins:
 *   - package: "@kiseki/chainnodes"
 *     config:
 *       account: "team-a"
 *       apikeys: ["${CHAINNODES_KEY}"]
 *       chains: ["ethereum", "base", "optimism"]
 * ```
 *
 * `account` is optional: with no account the instances are named
 * `chainnodes-<chain>`; with one they are named
 * `chainnodes-<account>-<chain>`. The gateway serializes requests
 * per key at about 2.6 HTTP requests per second across chains, so
 * every key of an entry declares the same shared bucket group
 * (derived from `account` below) and the engine meters one
 * budget for the whole account across chains and keys. A second
 * account is a second entry with its own group; two entries
 * without an account label collide on key labels at startup,
 * which is the registry telling the operator to name the
 * accounts.
 *
 * The attempt timeout defaults to 20 seconds, above the gateway
 * group timeout: this upstream's gateway retries failing calls
 * against its nodes, so limit and missing-data errors routinely
 * take 1–14 seconds to arrive. Cutting them off at 10 seconds
 * would misread them as transport failures — limit errors would
 * never reach the splitter, and domain answers would look like
 * provider sickness. An operator `timeout_ms` still wins.
 *
 * The per-chain hosts, method lists, archive depths, and the
 * bucket live in `defaults.ts`; the limit profiles in
 * `limits.ts`. This provider serves no canonical `kiseki_*`
 * methods (its gateway blocks the whole trace/debug surface), so
 * there is no translation table. Requests are forwarded as-is.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { CHAINNODES_COSTS } from "./costs.js"
import { defaults } from "./defaults.js"
import { matchChainnodesCapability } from "./errors.js"
import { chainnodesLimits } from "./limits.js"

export const Config = z.object({
  /**
   * Account label for multi-account setups. One plugin entry serves
   * one account; a second account is a second entry with a different
   * label. The label becomes part of instance names, key labels, and
   * the shared bucket group, so it must stay a plain slug. Omit it
   * for a single-account setup.
   */
  account: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "account must be a plain label")
    .optional(),
  /** Account keys; each serves every chain in `chains`. */
  apikeys: z.array(z.string().min(1)).min(1),
  /** Kiseki chain names this entry serves. */
  chains: z.array(z.string().min(1)).min(1),
  /** Per-instance timeout override (ms). */
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

/**
 * Default attempt timeout: the upstream gateway retries failing
 * calls internally, and its limit and missing-data errors were
 * measured at up to about 14 seconds. 20 seconds lets those
 * errors arrive as errors; the one observed hang past 60 seconds
 * is still cut off.
 */
export const CHAINNODES_DEFAULT_TIMEOUT_MS = 20_000

/**
 * Shared bucket group for one account: the name the engine meters
 * as one serialization budget across all chains and keys of the
 * account. With no account every key still shares one group,
 * under the fixed name `"default"` — a single-account setup is
 * one account, not one group per key. A different account is a
 * different name and therefore a different budget; the name is
 * the account label itself, so no two accounts can collide.
 */
export const chainnodesSharedBucket = (account: string | undefined): string =>
  account ?? "default"

/** Instance name: the chain, prefixed with the account when one is set. */
export const chainnodesInstanceName = (
  account: string | undefined,
  chain: string,
): string =>
  account === undefined ? `chainnodes-${chain}` : `chainnodes-${account}-${chain}`

/**
 * Key label: the account and the key's position. The same label on
 * every chain instance of the account, because the same key serves
 * them all; a different account never reuses the label for a
 * different key.
 */
export const chainnodesKeyLabel = (
  account: string | undefined,
  index: number,
): string => `chainnodes-${account ?? "default"}-${String.fromCharCode(97 + index)}`

export const ChainnodesProvider = {
  name: "chainnodes",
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
      const instances = defaults.chains[chain]
      if (instances === undefined) {
        throw new Error(`provider chainnodes: chain not served in defaults: ${chain}`)
      }
      for (const instance of instances) {
        const instanceName = chainnodesInstanceName(config.account, chain)
        const limits = chainnodesLimits(chain)
        const cfg: ProviderInstanceConfig = {
          name: instanceName,
          provider: instance.provider,
          package: "@kiseki/chainnodes",
          url_template: instance.url_template,
          apikeys: config.apikeys.map((token, index) => ({
            token,
            label: chainnodesKeyLabel(config.account, index),
            buckets: instance.buckets,
            // One budget per account across chains and keys: the
            // gateway serializes per key, not per chain.
            sharedBucket: chainnodesSharedBucket(config.account),
          })),
          methods: instance.methods,
          ...(instance.excludedMethods === undefined
            ? {}
            : { excludedMethods: instance.excludedMethods }),
          logsDepth: instance.logsDepth,
          stateDepth: instance.stateDepth,
          ...(instance.costs === undefined ? {} : { costs: instance.costs }),
          ...(instance.counts_batch_as_one_request === undefined
            ? {}
            : { counts_batch_as_one_request: instance.counts_batch_as_one_request }),
          timeout_ms: config.timeout_ms ?? CHAINNODES_DEFAULT_TIMEOUT_MS,
        }
        const adapter = createPoolAdapter(cfg, deps, {
          costs: CHAINNODES_COSTS,
          matchCapability: matchChainnodesCapability,
          limits,
        })
        engine.registerAdapter(instanceName, adapter)
        engine.registry.register({
          name: instanceName,
          provider: instance.provider,
          packageName: "@kiseki/chainnodes",
          chains: [chain],
          methods: instance.methods,
          ...(instance.excludedMethods === undefined
            ? {}
            : { excludedMethods: instance.excludedMethods }),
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
