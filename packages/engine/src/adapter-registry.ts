/**
 * Package-name → factory map, populated once by the composition root
 * (decision #37). Contains no routing logic by design.
 */

import type { AdapterFactory } from "./adapter.js"
import type { ProviderDefaults } from "./defaults.js"

/**
 * What config expansion reads: the simplified-form defaults of every
 * registered package. A package without defaults (e.g. `generic`) is
 * usable from the full form only. The registry is the only index
 * expansion consults, so a test can substitute a stub index instead.
 */
export type DefaultsIndex = {
  defaults(packageName: string): ProviderDefaults | undefined
  /** Package names that declare simplified-form defaults. */
  defaultNames(): string[]
  names(): string[]
}

export class ProviderAdapterRegistry implements DefaultsIndex {
  private readonly factories = new Map<string, AdapterFactory>()
  private readonly defaultsByPackage = new Map<string, ProviderDefaults>()

  register(packageName: string, factory: AdapterFactory, defaults?: ProviderDefaults): void {
    if (this.factories.has(packageName)) {
      throw new Error(`adapter package already registered: ${packageName}`)
    }
    this.factories.set(packageName, factory)
    if (defaults !== undefined) this.defaultsByPackage.set(packageName, defaults)
  }

  factory(packageName: string): AdapterFactory | undefined {
    return this.factories.get(packageName)
  }

  has(packageName: string): boolean {
    return this.factories.has(packageName)
  }

  names(): string[] {
    return [...this.factories.keys()]
  }

  defaults(packageName: string): ProviderDefaults | undefined {
    return this.defaultsByPackage.get(packageName)
  }

  defaultNames(): string[] {
    return [...this.defaultsByPackage.keys()]
  }
}
