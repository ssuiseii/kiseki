/**
 * ProviderRegistry — the engine service that enforces Kiseki's global rules
 * at registration time (config ownership B).
 *
 * A provider plugin owns its own Config and never knows about other
 * providers. When it activates, it registers here: its chains, methods,
 * archive flag, and its apikeys as `{ label, identityDigest }` pairs.
 * `identityDigest` is a SHA-256 digest of the `(provider, token)` identity,
 * computed by the registering plugin — the registry never sees, stores, or
 * logs a raw token.
 *
 * The registry rejects a conflicting registration with a clear error and the
 * plugin fails to activate. Rules enforced:
 *   1. one provider name, one registration;
 *   2. an apikey label is unique globally — the same label on a different
 *      identity, or the same identity under a different label, is rejected
 *      (bucket identity consistency);
 *   3. no registered method may match a blocked method pattern;
 *   4. every registered method pattern must be valid (trailing `*` only).
 */

import { isValidMethodPattern, matchesMethodPattern } from "./methods.js"
import type { MethodLimitProfile } from "./limits.js"

export type RegisteredApikey = {
  label: string
  /** SHA-256 hex digest of the `(provider, token)` identity. Never a token. */
  identityDigest: string
}

export type ProviderRegistration = {
  /** Instance name, e.g. "ankr-ethereum-node". Unique across the process. */
  name: string
  /** Provider name, e.g. "ankr". Shared by all instances of one provider. */
  provider: string
  /** Package that registered it, e.g. "@kiseki/ankr". */
  packageName: string
  chains: string[]
  methods: string[]
  excludedMethods?: string[]
  logsDepth: number | null
  stateDepth: number | null
  apikeys: RegisteredApikey[]
  /**
   * Method limit profiles declared by this provider (limits.ts), stored
   * so the planner can read a candidate's limits from the registry
   * snapshot without touching a live adapter.
   */
  limits?: readonly MethodLimitProfile[]
}

export type RegisteredProvider = ProviderRegistration & {
  registeredAtMs: number
}

export class ProviderRegistry {
  private readonly providers = new Map<string, RegisteredProvider>()
  private readonly labelToDigest = new Map<string, string>()
  private readonly digestToLabel = new Map<string, string>()
  private readonly blocked: string[]

  constructor(blockedMethods: readonly string[] = []) {
    this.blocked = [...blockedMethods]
  }

  register(registration: ProviderRegistration): RegisteredProvider {
    const { name, provider, packageName, chains, methods, excludedMethods, logsDepth, stateDepth, apikeys, limits } =
      registration
    if (this.providers.has(name)) {
      throw new Error(`provider already registered: ${name} (from ${packageName})`)
    }
    for (const pattern of methods) {
      if (!isValidMethodPattern(pattern)) {
        throw new Error(`provider ${name}: invalid method pattern ${JSON.stringify(pattern)}`)
      }
      for (const blocked of this.blocked) {
        if (matchesMethodPattern(blocked, pattern) || matchesMethodPattern(pattern, blocked)) {
          throw new Error(`provider ${name}: method ${JSON.stringify(pattern)} is blocked`)
        }
      }
    }
    // The deny list is validated exactly like the allow list: a typo
    // there fails the same way at startup instead of silently
    // narrowing (or widening, when the typo never matches) coverage
    // at runtime. An exclusion that matches a blocked method is
    // harmless — it only narrows coverage — so blocked methods are
    // not checked here.
    for (const pattern of excludedMethods ?? []) {
      if (!isValidMethodPattern(pattern)) {
        throw new Error(`provider ${name}: invalid excluded method pattern ${JSON.stringify(pattern)}`)
      }
    }
    for (const key of apikeys) {
      const seenDigest = this.labelToDigest.get(key.label)
      if (seenDigest !== undefined && seenDigest !== key.identityDigest) {
        throw new Error(
          `apikey label ${JSON.stringify(key.label)} is already used by a different identity (provider ${name})`,
        )
      }
      const seenLabel = this.digestToLabel.get(key.identityDigest)
      if (seenLabel !== undefined && seenLabel !== key.label) {
        throw new Error(
          `apikey identity for provider ${name} is already registered under label ${JSON.stringify(seenLabel)}`,
        )
      }
    }
    const registered: RegisteredProvider = {
      name,
      provider,
      packageName,
      chains: [...chains],
      methods: [...methods],
      ...(excludedMethods === undefined ? {} : { excludedMethods: [...excludedMethods] }),
      logsDepth,
      stateDepth,
      apikeys: apikeys.map((key) => ({ ...key })),
      ...(limits === undefined ? {} : { limits: [...limits] }),
      registeredAtMs: Date.now(),
    }
    this.providers.set(name, registered)
    for (const key of apikeys) {
      this.labelToDigest.set(key.label, key.identityDigest)
      this.digestToLabel.set(key.identityDigest, key.label)
    }
    return registered
  }

  unregister(name: string): boolean {
    const registered = this.providers.get(name)
    if (registered === undefined) return false
    this.providers.delete(name)
    for (const key of registered.apikeys) {
      this.labelToDigest.delete(key.label)
      this.digestToLabel.delete(key.identityDigest)
    }
    return true
  }

  get(name: string): RegisteredProvider | undefined {
    return this.providers.get(name)
  }

  names(): string[] {
    return [...this.providers.keys()]
  }

  /** Providers serving a chain, for the router. */
  forChain(chain: string): RegisteredProvider[] {
    return [...this.providers.values()].filter((provider) => provider.chains.includes(chain))
  }

  /** A registered instance's declared profile for a method, if any. */
  limitProfileFor(name: string, method: string): MethodLimitProfile | undefined {
    return this.providers.get(name)?.limits?.find((profile) => profile.method === method)
  }
}
