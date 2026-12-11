/**
 * Simplified-config defaults: what a provider package declares so a user
 * never has to write it (see "Penyederhanaan konfigurasi" in the proposals).
 *
 * A provider package that exports `defaults` is usable from the simplified
 * form (`providers` + `chains`); a package without it — `generic` — stays
 * config-driven and can only be used from the full form.
 *
 * The defaults describe the Free tier only. A paid plan that serves more
 * methods, more chains, or a chain through a different host is expressed
 * with a partial override or the full form, never by widening these tables.
 *
 * Numbers here come from the provider research notes. An unmeasured value
 * must be marked as a conservative assumption in the package that declares
 * it, never presented as a measurement.
 */

import type { BucketSpec } from "./bucket.js"

/**
 * One instance a provider expands to on one chain.
 *
 * Most providers expand to exactly one instance per chain. Ankr expands to
 * two (Advanced API + node, metered in different units), Blockscout expands
 * to one or two depending on the chain (universal host, plus the public
 * per-instance host where one is known).
 */
export type ProviderInstanceDefaults = {
  /**
   * Appended to `<provider>-<chain>` to form the instance name; empty for a
   * provider's single instance (`alchemy-ethereum`), e.g. `"aapi"` /
   * `"node"` for Ankr, `"public"` for a Blockscout public instance.
   */
  suffix: string
  /**
   * Bucket-sharing identity for this instance. Usually the provider name;
   * Ankr's two instances use different identities (`ankr-aapi`,
   * `ankr-node`) because they are metered in different units.
   */
  provider: string
  url_template: string
  methods: string[]
  /** Deny list, see `Capability.excludedMethods` (Topic 3). */
  excludedMethods?: string[]
  /** Archive depths, see `Capability` (Topic 2). */
  logsDepth: number | null
  stateDepth: number | null
  /** Default buckets for every apikey of this instance. */
  buckets: BucketSpec[]
  /** Per-instance cost overrides, when the instance is priced differently. */
  costs?: Record<string, number>
  counts_batch_as_one_request?: boolean
  /**
   * When true, this instance does not use the provider's apikeys at all: it
   * uses the synthetic public key (`token: "public"`, label `public`) with
   * the buckets above as a safety valve. Only the Blockscout public
   * per-instance host uses this today.
   */
  publicKey?: boolean
}

/**
 * Everything the simplified form needs to know about one provider.
 *
 * `chains` maps a kiseki chain name to the instances the provider expands
 * to on that chain. A chain with no entry is not served by the provider in
 * the simplified form: naming it is a startup error, never a guessed URL.
 */
export type ProviderDefaults = {
  /** Adapter package name, e.g. `"alchemy"`. Matches the `package:` key. */
  package: string
  /**
   * When true, the provider takes no apikeys: the `providers` entry may
   * omit `apikeys` and expansion synthesizes the public key above. No
   * registered package is keyless today; the shape exists so a future
   * keyless package (e.g. BSCTrace) needs no expansion change.
   */
  keyless?: boolean
  chains: Record<string, ProviderInstanceDefaults[]>
}
