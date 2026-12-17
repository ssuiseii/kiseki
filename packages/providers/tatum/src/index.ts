/**
 * `@kiseki/tatum` — Cordis component for the Tatum provider.
 *
 * Config ownership B: this package owns its own Config and never imports
 * another provider and never sees gateway config. On activation it
 * builds one pool adapter per chain instance from its own `defaults`
 * and registers each instance with the engine registry, which enforces
 * the global rules (label uniqueness, bucket identity, blocked
 * methods). On dispose it unregisters them; quota state lives in the
 * engine service, so it survives the swap.
 *
 * One account key serves every chain (the key travels in the
 * `x-api-key` header; the chain is chosen by host), so the config
 * takes a plain key list, reused per chain:
 *
 * ```yaml
 * plugins:
 *   - package: "@kiseki/tatum"
 *     config:
 *       account: "team-a"
 *       apikeys: ["${TATUM_KEY}"]
 *       chains: ["ethereum", "bsc"]
 * ```
 *
 * `account` is optional: with no account the instances are named
 * `tatum-<chain>`; with one they are named `tatum-<account>-<chain>`.
 * The rate limit is per account (3 requests per second, shared across
 * the account's keys), so every key of an entry declares the same
 * shared bucket group (derived from `account` below) and the engine
 * meters one 3-credit budget for the whole account across chains and
 * keys. A second account is a second entry with its own group; two
 * entries without an account label collide on key labels at startup,
 * which is the registry telling the operator to name the accounts.
 *
 * The per-chain hosts, method lists, archive depths, and the bucket
 * live in `defaults.ts`; the `eth_getLogs` profiles in `limits.ts`.
 * Requests are forwarded as-is: no tracer is ever injected into a
 * `debug_*` call.
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import {
  createPoolAdapter,
  type CoreDeps,
  type ProviderInstanceConfig,
} from "@kiseki/engine"
import { TATUM_COSTS } from "./costs.js"
import { defaults } from "./defaults.js"
import { matchTatumCapability } from "./errors.js"
import { tatumLimits } from "./limits.js"
import { TATUM_TRANSLATIONS } from "./translate.js"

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
 * Shared bucket group for one account: the name the engine meters as
 * one 3-requests-per-second budget across all chains and keys of the
 * account. With no account every key still shares one group, under
 * the fixed name `"default"` — a single-account setup is one account,
 * not one group per key. A different account is a different name and
 * therefore a different budget; the name is the account label itself,
 * so no two accounts can collide.
 */
export const tatumSharedBucket = (account: string | undefined): string =>
  account ?? "default"

/** Instance name: the chain, prefixed with the account when one is set. */
export const tatumInstanceName = (account: string | undefined, chain: string): string =>
  account === undefined ? `tatum-${chain}` : `tatum-${account}-${chain}`

/**
 * Key label: the account and the key's position. The same label on
 * every chain instance of the account, because the same key serves
 * them all; a different account never reuses the label for a
 * different key.
 */
export const tatumKeyLabel = (account: string | undefined, index: number): string =>
  `tatum-${account ?? "default"}-${String.fromCharCode(97 + index)}`

export const TatumProvider = {
  name: "tatum",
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
        throw new Error(`provider tatum: chain not served in defaults: ${chain}`)
      }
      for (const instance of instances) {
        const instanceName = tatumInstanceName(config.account, chain)
        const limits = tatumLimits(chain)
        const cfg: ProviderInstanceConfig = {
          name: instanceName,
          provider: instance.provider,
          package: "@kiseki/tatum",
          url_template: instance.url_template,
          apikeys: config.apikeys.map((token, index) => ({
            token,
            label: tatumKeyLabel(config.account, index),
            buckets: instance.buckets,
            // One budget per account across chains and keys: the
            // upstream meters the account, not the key.
            sharedBucket: tatumSharedBucket(config.account),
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
          ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
        }
        const adapter = createPoolAdapter(cfg, deps, {
          costs: TATUM_COSTS,
          matchCapability: matchTatumCapability,
          limits,
          translations: TATUM_TRANSLATIONS,
          // The key travels in a header, never in the URL.
          headers: (token) => ({ "x-api-key": token }),
        })
        engine.registerAdapter(instanceName, adapter)
        engine.registry.register({
          name: instanceName,
          provider: instance.provider,
          packageName: "@kiseki/tatum",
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
