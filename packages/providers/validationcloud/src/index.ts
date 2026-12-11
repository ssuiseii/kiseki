/**
 * `@kiseki/validationcloud` — Cordis component for the Validation Cloud
 * provider.
 *
 * Config ownership B: this package owns its own Config and never imports
 * another provider and never sees gateway config. On activation it builds
 * one pool adapter per chain instance from its own `defaults` and registers
 * each instance with the engine registry, which enforces the global rules
 * (label uniqueness, bucket identity, blocked methods). On dispose it
 * unregisters them; quota state lives in the engine service, so it
 * survives the swap.
 *
 * This provider serves standard EVM JSON-RPC methods; it has no `kiseki_*`
 * translation table, so none exists here — like dRPC and Alchemy, this is
 * a node-only provider.
 *
 * The config shape differs from every other provider on purpose. Each
 * chain endpoint has its OWN key, so the usual `apikeys` list (one list
 * reused for every chain) cannot express this provider at all. Instead
 * this package takes its keys as a map from chain to key, one plugin
 * entry per account:
 *
 * ```yaml
 * plugins:
 *   - package: "@kiseki/validationcloud"
 *     config:
 *       account: "team-a"
 *       apikeys:
 *         ethereum: "${VC_A_ETH_KEY}"
 *         bsc: "${VC_A_BSC_KEY}"
 *         polygon: "${VC_A_POLYGON_KEY}"
 *         base: "${VC_A_BASE_KEY}"
 *         optimism: "${VC_A_OP_KEY}"
 *       chains: ["ethereum", "bsc", "polygon", "base", "optimism"]
 * ```
 *
 * `account` is optional: with no account the instances are named
 * `validationcloud-<chain>`; with one they are named
 * `validationcloud-<account>-<chain>`. The key label always carries the
 * chain and the account, because a label is globally unique in the
 * registry — the same label on a different key is a startup error, and
 * a bare `validationcloud-a` label would collide across chains.
 *
 * The per-chain limits, archive depths, method lists and the 120
 * requests-per-second bucket live in `defaults.ts` and `limits.ts`.
 * The bucket is shared per account, not per chain: every chain instance
 * of one account declares the same shared bucket group (derived from
 * `account` below), so the 120 requests per second is metered once for
 * the whole account even though each chain sends with its own key.
 * Different accounts are different groups and never share credits.
 * Requests are forwarded as-is: no tracer is ever injected into a
 * `debug_*` call, and no `toBlock` is ever clamped here (the engine
 * dispatcher clamps a numeric `toBlock` above the observed head in its
 * pre-flight, before planning, so this package never sends a range past
 * the head upstream).
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { VALIDATIONCLOUD_COSTS } from "./costs.js"
import { defaults } from "./defaults.js"
import { matchValidationcloudCapability } from "./errors.js"
import { validationcloudLimits } from "./limits.js"

export const Config = z.object({
  /**
   * Account label for multi-account setups. One plugin entry serves one
   * account; a second account is a second entry with a different label.
   * The label becomes part of instance names and key labels, so it must
   * stay a plain slug. Omit it for a single-account setup.
   */
  account: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "account must be a plain label")
    .optional(),
  /**
   * One key per chain, keyed by Kiseki chain name. Only the chains listed
   * in `chains` need an entry; a requested chain without a key is a
   * startup error. Extra entries are ignored.
   */
  apikeys: z.record(z.string(), z.string().min(1)),
  /** Kiseki chain names this entry serves. */
  chains: z.array(z.string().min(1)).min(1),
  /** Per-instance timeout override (ms). */
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

/**
 * Shared bucket group for one account: the name the engine meters as one
 * 120-requests-per-second budget across all chains of the account. With
 * no account every chain still shares one group, under the fixed name
 * `"default"` — a single-account setup is one account, not one group per
 * chain. A different account is a different name and therefore a
 * different budget; the name is the account label itself, so no two
 * accounts can collide.
 */
export const validationcloudSharedBucket = (account: string | undefined): string =>
  account ?? "default"

/** Instance name: the chain, prefixed with the account when one is set. */
export const validationcloudInstanceName = (
  account: string | undefined,
  chain: string,
): string =>
  account === undefined ? `validationcloud-${chain}` : `validationcloud-${account}-${chain}`

/**
 * Key label: the instance name. One key serves one chain of one account,
 * so the instance name already identifies the key uniquely, and it
 * carries exactly the two facts a colliding label must not lose (chain
 * and account).
 */
export const validationcloudKeyLabel = (
  account: string | undefined,
  chain: string,
): string => validationcloudInstanceName(account, chain)

export const ValidationcloudProvider = {
  name: "validationcloud",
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
        throw new Error(`provider validationcloud: chain not served in defaults: ${chain}`)
      }
      const token = config.apikeys[chain]
      if (token === undefined) {
        throw new Error(`provider validationcloud: no apikey configured for chain ${chain}`)
      }
      for (const instance of instances) {
        const instanceName = validationcloudInstanceName(config.account, chain)
        const limits = validationcloudLimits(chain)
        const cfg: ProviderInstanceConfig = {
          name: instanceName,
          provider: instance.provider,
          package: "@kiseki/validationcloud",
          url_template: instance.url_template,
          apikeys: [
            {
              token,
              label: validationcloudKeyLabel(config.account, chain),
              buckets: instance.buckets,
              // One budget per account across all chains: the keys stay
              // per chain (each request still goes out with its own
              // chain's key), only the bucket array is shared.
              sharedBucket: validationcloudSharedBucket(config.account),
            },
          ],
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
          ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
        }
        const adapter = createPoolAdapter(cfg, deps, {
          costs: VALIDATIONCLOUD_COSTS,
          matchCapability: matchValidationcloudCapability,
          limits,
        })
        engine.registerAdapter(instanceName, adapter)
        engine.registry.register({
          name: instanceName,
          provider: instance.provider,
          packageName: "@kiseki/validationcloud",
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
