/**
 * Simplified-form expansion.
 *
 * A config file that carries a top-level `providers` key uses the simplified
 * form: apikeys are defined once per provider, chains only name providers,
 * and everything else (URL, methods, archive, buckets) comes from the
 * provider package's defaults descriptor. This module expands that form to
 * the full form BEFORE the zod shape and cross-field validation in
 * `load.ts`, so the existing validation, bucket sharing, and reload
 * behaviour all apply unchanged to the expanded result.
 *
 * Expansion never sees a token value in an error message: problems name the
 * provider, chain, or config path, never the key.
 */

import { stringify as stringifyYaml } from "yaml"
import { z } from "zod"
import type { BucketSpec, DefaultsIndex, ProviderDefaults } from "upstream-core"
import {
  bucketSchema,
  defaultsSchema,
  limitsSchema,
  metricsSchema,
  serverSchema,
  type KisekiConfig,
} from "./schema"
import type { ConfigIssue } from "./validate"

/** `a`, `b`, …, `z`, `aa`, `ab`, … — labels are positional, hence stable. */
const autoLabel = (index: number): string => {
  let label = ""
  let n = index
  do {
    label = String.fromCharCode(97 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return label
}

/** One apikey as written in `providers.<name>.apikeys`. */
const simpleApikeySchema = z.union([
  z.string().min(1),
  z.strictObject({
    token: z.string().min(1),
    label: z.string().min(1).optional(),
    buckets: z.array(bucketSchema).min(1).optional(),
  }),
])

/**
 * Partial override for one upstream in a chain list. Only these fields may
 * be overridden per chain; `buckets` in particular is rejected here (see the
 * pre-check below) because buckets are declared per key in `providers`.
 */
const partialOverrideSchema = z.strictObject({
  provider: z.string().min(1),
  methods: z.array(z.string().min(1)).min(1).optional(),
  archive: z.boolean().optional(),
  costs: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  url_template: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
  counts_batch_as_one_request: z.boolean().optional(),
})

const chainUpstreamSchema = z.union([z.string().min(1), partialOverrideSchema])

const simpleProviderSchema = z
  .strictObject({
    apikeys: z.array(simpleApikeySchema).min(1).optional(),
  })
  .nullable()

const simpleChainSchema = z.strictObject({
  upstreams: z.array(chainUpstreamSchema).min(1),
})

export const simpleConfigSchema = z.strictObject({
  server: serverSchema,
  defaults: defaultsSchema.prefault({}),
  providers: z
    .record(z.string().min(1), simpleProviderSchema)
    .refine((providers) => Object.keys(providers).length > 0, {
      message: "at least one provider must be defined",
    }),
  chains: z.record(z.string().min(1), simpleChainSchema),
  limits: limitsSchema.prefault({}),
  metrics: metricsSchema.prefault({}),
})

export type SimpleConfig = z.output<typeof simpleConfigSchema>

type NormalizedKey = {
  token: string
  label: string
  /** Explicit per-key buckets from the object form, if any. */
  buckets?: BucketSpec[]
}

type ProviderKeys =
  | { kind: "keyless" }
  | { kind: "keyed"; keys: NormalizedKey[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Full-form upstream objects and per-chain `buckets` are not valid in a
 * simplified file; zod would report them as unrecognized keys, which hides
 * the real mistake (the file uses the simplified form). Catch them first
 * with a message that names the confusion.
 */
const preCheckIssues = (raw: Record<string, unknown>): ConfigIssue[] => {
  const issues: ConfigIssue[] = []
  if (!isRecord(raw.chains)) return issues
  for (const [chain, chainConfig] of Object.entries(raw.chains)) {
    if (!isRecord(chainConfig) || !Array.isArray(chainConfig.upstreams)) continue
    for (const [index, entry] of chainConfig.upstreams.entries()) {
      if (!isRecord(entry)) continue
      const base = `chains.${chain}.upstreams[${index}]`
      if ("name" in entry || "package" in entry || "apikeys" in entry) {
        issues.push({
          path: base,
          message:
            "full-form upstream objects are not allowed in a simplified config (this file uses \"providers\"); use a partial override ({ provider, methods, archive, costs, url_template, timeout_ms, counts_batch_as_one_request }) or write the full form in a separate file without \"providers\"",
        })
      }
      if ("buckets" in entry) {
        issues.push({
          path: `${base}.buckets`,
          message:
            "buckets cannot be overridden per chain; declare buckets per key in providers.<name>.apikeys",
        })
      }
    }
  }
  return issues
}

const zodIssues = (error: {
  issues: { path: PropertyKey[]; message: string }[]
}): ConfigIssue[] =>
  error.issues.map((issue) => ({
    path: issue.path.length === 0 ? "(root)" : issue.path.map(String).join("."),
    message: issue.message,
  }))

/** Resolve and normalize one provider's apikeys against its descriptor. */
const resolveKeys = (
  name: string,
  entry: {
    apikeys?: (string | { token: string; label?: string; buckets?: BucketSpec[] })[]
  } | null,
  defaults: ProviderDefaults,
): { keys: ProviderKeys | undefined; errors: ConfigIssue[] } => {
  const errors: ConfigIssue[] = []
  const rawKeys = entry?.apikeys
  if (rawKeys === undefined) {
    if (defaults.keyless === true) return { keys: { kind: "keyless" }, errors }
    errors.push({
      path: `providers.${name}.apikeys`,
      message: `provider "${name}" requires at least one apikey`,
    })
    return { keys: undefined, errors }
  }
  if (defaults.keyless === true) {
    errors.push({
      path: `providers.${name}.apikeys`,
      message: `provider "${name}" takes no apikeys`,
    })
    return { keys: undefined, errors }
  }

  const keys: NormalizedKey[] = []
  const labels = new Set<string>()
  for (const [position, raw] of rawKeys.entries()) {
    const normalized: NormalizedKey =
      typeof raw === "string"
        ? { token: raw, label: autoLabel(position) }
        : {
            token: raw.token,
            label: raw.label ?? autoLabel(position),
            ...(raw.buckets === undefined ? {} : { buckets: raw.buckets }),
          }
    if (labels.has(normalized.label)) {
      errors.push({
        path: `providers.${name}.apikeys[${position}].label`,
        message: `apikey label "${normalized.label}" is duplicated in provider "${name}"`,
      })
    }
    labels.add(normalized.label)
    keys.push(normalized)
  }

  // An explicit bucket override must mean the same thing in every instance
  // the provider expands to. When the keyed templates disagree on bucket
  // shape (Ankr: credits vs RPS/RPM), the override is ambiguous and is
  // rejected instead of silently rebuilding one bucket and discarding the
  // other's spent credits.
  if (keys.some((key) => key.buckets !== undefined)) {
    const shapes = new Set(
      Object.values(defaults.chains)
        .flat()
        .filter((template) => template.publicKey !== true)
        .map((template) => JSON.stringify(template.buckets)),
    )
    if (shapes.size > 1) {
      errors.push({
        path: `providers.${name}.apikeys`,
        message: `provider "${name}" expands to instances with different bucket shapes, so buckets cannot be overridden here; use the full form for this provider`,
      })
    }
  }

  return { keys: { kind: "keyed", keys }, errors }
}

export type ExpandResult =
  | { ok: true; value: unknown }
  | { ok: false; errors: ConfigIssue[] }

/**
 * Expand a simplified config (already interpolated) to the full form.
 * Returns the full-form value, ready for the zod shape and cross-field
 * validation in `load.ts`. All expansion problems are reported at once.
 */
export const expandSimpleConfig = (raw: unknown, index: DefaultsIndex): ExpandResult => {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ path: "(root)", message: "config file is empty" }] }
  }

  const preCheck = preCheckIssues(raw)
  if (preCheck.length > 0) return { ok: false, errors: preCheck }

  const parsed = simpleConfigSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, errors: zodIssues(parsed.error) }
  const config = parsed.data

  const errors: ConfigIssue[] = []
  const providers = new Map<string, { defaults: ProviderDefaults; keys: ProviderKeys }>()

  for (const [name, entry] of Object.entries(config.providers)) {
    const defaults = index.defaults(name)
    if (defaults === undefined) {
      if (index.names().includes(name)) {
        errors.push({
          path: `providers.${name}`,
          message: `provider "${name}" has no simplified-form defaults; use the full form (write the upstream with name, package, url_template, apikeys, methods and archive)`,
        })
      } else {
        errors.push({
          path: `providers.${name}`,
          message: `unknown provider "${name}" (providers with simplified defaults: ${index.defaultNames().sort().join(", ") || "none"})`,
        })
      }
      continue
    }
    const resolved = resolveKeys(name, entry, defaults)
    errors.push(...resolved.errors)
    if (resolved.keys !== undefined) providers.set(name, { defaults, keys: resolved.keys })
  }
  if (errors.length > 0) return { ok: false, errors }

  const chains: Record<string, { upstreams: Record<string, unknown>[] }> = {}
  for (const [chain, chainConfig] of Object.entries(config.chains)) {
    const upstreams: Record<string, unknown>[] = []
    for (const [position, entry] of chainConfig.upstreams.entries()) {
      const base = `chains.${chain}.upstreams[${position}]`
      const providerName = typeof entry === "string" ? entry : entry.provider
      const override = typeof entry === "string" ? undefined : entry
      const found = providers.get(providerName)
      if (found === undefined) {
        errors.push({
          path: base,
          message: `unknown provider "${providerName}" (defined in providers: ${[...providers.keys()].sort().join(", ") || "none"})`,
        })
        continue
      }
      const { defaults, keys } = found
      const templates = defaults.chains[chain]
      if (templates === undefined) {
        errors.push({
          path: base,
          message: `provider "${providerName}" does not serve chain "${chain}" (supported chains: ${Object.keys(defaults.chains).sort().join(", ")})`,
        })
        continue
      }
      if (
        templates.length > 1 &&
        override !== undefined &&
        (override.methods !== undefined ||
          override.archive !== undefined ||
          override.url_template !== undefined)
      ) {
        errors.push({
          path: base,
          message: `provider "${providerName}" expands to ${templates.length} instances on chain "${chain}", so methods, archive and url_template cannot be overridden here; use the full form`,
        })
        continue
      }
      for (const template of templates) {
        const name = `${providerName}-${chain}${template.suffix === "" ? "" : `-${template.suffix}`}`
        const apikeys =
          template.publicKey === true || keys.kind === "keyless"
            ? [{ token: "public", label: "public", buckets: template.buckets }]
            : keys.keys.map((key) => ({
                token: key.token,
                label: key.label,
                buckets: key.buckets ?? template.buckets,
              }))
        const costs = override?.costs ?? template.costs
        const countsBatchAsOne =
          override?.counts_batch_as_one_request ?? template.counts_batch_as_one_request
        upstreams.push({
          name,
          provider: template.provider,
          package: defaults.package,
          url_template: override?.url_template ?? template.url_template,
          apikeys,
          methods: override?.methods ?? template.methods,
          archive: override?.archive ?? template.archive,
          ...(costs === undefined ? {} : { costs }),
          ...(countsBatchAsOne === undefined
            ? {}
            : { counts_batch_as_one_request: countsBatchAsOne }),
          ...(override?.timeout_ms === undefined ? {} : { timeout_ms: override.timeout_ms }),
        })
      }
    }
    chains[chain] = { upstreams }
  }
  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    value: {
      server: config.server,
      defaults: config.defaults,
      chains,
      limits: config.limits,
      metrics: config.metrics,
    },
  }
}

/**
 * Render a loaded (already expanded) config as YAML for `--expand`.
 * Every token is replaced by `<redacted>` — the output shows names, URLs,
 * methods, and bucket numbers, never a secret value.
 */
export const formatExpandedConfig = (config: KisekiConfig): string => {
  const redacted = {
    server: {
      ...config.server,
      auth: {
        ...config.server.auth,
        keys: config.server.auth.keys.map((key) => ({ token: "<redacted>", label: key.label })),
      },
    },
    defaults: config.defaults,
    chains: Object.fromEntries(
      Object.entries(config.chains).map(([chain, chainConfig]) => [
        chain,
        {
          upstreams: chainConfig.upstreams.map((upstream) => ({
            ...upstream,
            apikeys: upstream.apikeys.map((key) => ({ ...key, token: "<redacted>" })),
          })),
        },
      ]),
    ),
    limits: config.limits,
    metrics: config.metrics,
  }
  return stringifyYaml(redacted)
}
