# Developing providers

A provider is a package that teaches Kiseki how to talk to one
upstream: its endpoint, its method patterns, its rate limits, and —
for explorer upstreams — how its answers map onto the canonical
`kiseki_*` methods. This guide walks through adding one, using a
`drpc` node provider as the example. The simplest working provider
to copy is `@kiseki/generic`
(`packages/providers/generic/src/index.ts`).

## Package layout

```
packages/providers/drpc/
  package.json            # name: "@kiseki/drpc"
  src/
    index.ts              # the Cordis component (Config + apply)
    defaults.ts           # endpoint URLs, chains, buckets per instance
    costs.ts              # cost table (credits per method)
    errors.ts             # capability-error matcher
    limits.ts             # eth_getLogs limit profile
    translate.ts          # canonical translations (only if serving kiseki_*)
```

A provider that serves only standard methods (like `drpc` would)
needs no `translate.ts`. A provider that serves canonical methods
adds one translation per method it covers.

## The component

A provider is a Cordis component. It owns its own `Config` (a Zod
schema), injects the engine service, and registers one adapter per
chain in `apply`. It returns a dispose function that unregisters
everything:

```ts
import { z } from "zod"
import { createPoolAdapter, type CoreDeps, type ProviderInstanceConfig } from "@kiseki/engine"
import { DRPC_DEFAULTS } from "./defaults.js"
import { DRPC_CU } from "./costs.js"
import { matchDrpcCapability } from "./errors.js"
import { drpcLimits } from "./limits.js"

export const Config = z.object({
  apikeys: z.array(z.string().min(1)).default([]),
  chains: z.array(z.string().min(1)).min(1),
  timeout_ms: z.number().int().positive().optional(),
})

export type Config = z.infer<typeof Config>

export const DrpcProvider = {
  name: "drpc",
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
      const instanceName = `drpc-${chain}`
      // Archive depth is per-chain for dRPC, not a boolean: Ethereum
      // and Optimism are full archive, BSC is not (10,000 blocks,
      // conservative). The real package reads these from its defaults.
      const depths =
        chain === "bsc"
          ? { logsDepth: 10_000, stateDepth: 10_000 }
          : { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }
      const cfg: ProviderInstanceConfig = {
        name: instanceName,
        provider: "drpc",
        package: "@kiseki/drpc",
        url_template: `https://lb.drpc.live/${chain}/{apikey}`,
        apikeys: config.apikeys.map((token, index) => ({
          token,
          label: String.fromCharCode(97 + index),
          buckets: [{ capacity: 500, refill_per_second: 500 }],
        })),
        methods: ["eth_*", "trace_*", "debug_traceTransaction"],
        excludedMethods: [
          "eth_newFilter",
          "eth_getFilterChanges",
          "eth_getFilterLogs",
          "eth_newBlockFilter",
          "eth_newPendingTransactionFilter",
          "txpool_*",
        ],
        logsDepth: depths.logsDepth,
        stateDepth: depths.stateDepth,
        ...(config.timeout_ms === undefined ? {} : { timeout_ms: config.timeout_ms }),
      }
      const adapter = createPoolAdapter(cfg, deps, {
        costs: DRPC_CU,
        matchCapability: matchDrpcCapability,
        limits: drpcLimits(depths),
      })
      engine.registerAdapter(instanceName, adapter)
      engine.registry.register({
        name: instanceName,
        provider: "drpc",
        packageName: "@kiseki/drpc",
        chains: [chain],
        methods: ["eth_*", "trace_*", "debug_traceTransaction"],
        excludedMethods: cfg.excludedMethods,
        logsDepth: depths.logsDepth,
        stateDepth: depths.stateDepth,
        limits: drpcLimits(depths),
        apikeys: cfg.apikeys.map((key) => ({
          label: key.label,
          identityDigest: createHash("sha256").update(`drpc:${key.token}`).digest("hex"),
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
```

Notes on the pieces:

- **`url_template`** supports the `{apikey}` placeholder, replaced
  with the key when the request is sent. The chain is not a
  placeholder: the instance is built once per chain, so bake it
  into the URL (as the `/${chain}/` above does). How a key is sent (path, query, header) is the provider's business — see the
  named providers for the variants.
- **`methods`** are patterns (`eth_*`, `drpc_*`, …). The router
  matches the requested method against them; a method no instance
  covers is `-32601`.
- **`buckets`** are the quota for one key: `capacity` requests in a
  burst, refilling at `refill_per_second`. Measure the upstream's
  real limits and encode them here — guessing high gets the key
  rate-limited upstream; guessing low wastes capacity.
- **`identityDigest`** is a SHA-256 of `provider:token`. The
  registry enforces the global rules on it: one label maps to one
  key, and the same key cannot register under two labels. A
  violation fails registration at startup.

## Defaults, costs, errors

- **`defaults.ts`** exports a `ProviderDefaults`: the package name
  and, per chain, the instance templates (URL, method patterns,
  archive depths, buckets). Keep anything plan-dependent out of the
  defaults — the `Config` narrows them at runtime.
- **`costs.ts`** exports a `CostTable`: what one call of each
  method costs against the bucket. Costs are in the provider's own
  units; the engine only compares them within a provider.
- **`errors.ts`** exports a capability matcher
  (`(error) => "block_range" | "result_count" | null`, roughly):
  it tells the engine which upstream errors are capability
  mismatches (route elsewhere) rather than answers. It must never
  claim an error it does not recognise — return `null` and let the
  generic matcher decide.
- **`matchRateLimit`** is an optional second hook in `errors.ts`,
  passed to `createPoolAdapter` alongside `matchCapability`. It
  claims a per-item rate-limit error inside an HTTP 200 body —
  an error entry the generic classification would otherwise surface
  as a final domain error. Declare it only when the provider's
  rate-limit shape inside a successful body was measured live:
  rate-limit codes are provider-specific (one provider's `-32005`
  is another's result cap), so match on the message as well as the
  code, and return `false` for anything unrecognised. A claimed
  item is treated as rate-limited: the key parks and the item
  fails over or waits, instead of failing the request. A provider
  that declares no hook keeps the generic behaviour.

## Declaring `eth_getLogs` limits

The planner never hardcodes a provider's limits. Declare them in
`limits.ts` as `MethodLimitProfile`s. The example below is the real
dRPC profile, measured 2026-12-09 (182 probes): a 101-block
inclusive window passes and 102 fails, and the result cap is 20,000
even though the provider docs say 10,000. Archive depth is not a
boolean — declare `logsDepth` and `stateDepth` per chain
(`Infinity` reaches genesis, a number is a sliding window back
from the head, `null` is unknown or unserved); in the real dRPC
package Ethereum and Optimism declare `Infinity` and BSC declares
10,000 for both.

```ts
import type { MethodLimitProfile } from "@kiseki/engine"

export const DRPC_LIMITS: readonly MethodLimitProfile[] = [
  {
    method: "eth_getLogs",
    maxBlockRange: 101,      // inclusive max span of one call, or null when unknown
    maxResults: 20000,       // max results of one call, or null when unknown
    logsDepth: Number.POSITIVE_INFINITY,   // how far back logs reach from head
    stateDepth: Number.POSITIVE_INFINITY,  // how far back state reads reach
    matchLimitError: (error) => {
      if (error.code === 35 && /ranges over \d+ blocks/i.test(error.message)) {
        return "block_range"
      }
      if (error.code === -32602 && /query exceeds max results \d+/i.test(error.message)) {
        return "result_count"
      }
      return null
    },
  },
]
```

- Use `null` for a limit you have not measured. The planner then
  starts conservatively (10-block chunks) and adapts from observed
  results. An invented number is worse than `null`: it makes the
  planner send requests the upstream rejects.
- If the provider has a block-range limit whose threshold varies
  (the same range sometimes passes, sometimes fails), set
  `maxBlockRange: null` and `unknownRangeLimit: true` — the planner
  caps density-derived chunks conservatively instead of trusting a
  threshold.
- `matchLimitError` must match on the error's message as well as
  its code when the code is shared with other errors (e.g. a
  provider that reports a range limit with the generic `-32600`).
  Returning `null` means "not a limit error I recognise".

A provider that declares no profile at all (like a generic provider
with no limits declared) gets the same conservative treatment:
10-block chunks and the generic limit matcher.

## Serving canonical methods

Add a `translate.ts` with one `MethodTranslation` per canonical
method the provider can serve:

```ts
import type { MethodTranslation } from "@kiseki/engine"

export const translations: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getTokenTransfers",
    upstream: "drpc_getTokenTransfers",   // the provider's real method, if any
    transport: "jsonrpc",                 // or "http" for a REST endpoint
    mapRequest: (params, chain) => { /* canonical params -> upstream params */ },
    mapResponse: (result, params, chain) => { /* upstream result -> canonical result */ },
  },
]
```

Rules the engine enforces:

- Validate input with `parseCanonicalParams` and output with
  `parseCanonicalResult` — the canonical schemas in
  `packages/engine/src/canonical/namespace.ts` are the single source
  of truth for the wire shape. Two providers must never drift into
  two slightly different shapes.
- Sort list results newest-first and normalise explicitly in
  `mapResponse` (lowercase addresses, minimal hex, unpadded
  `valueRaw`) — never rely on the upstream's native order or
  casing.
- A translation can throw `CanonicalDomainError` for "the upstream
  answered, but this thing does not exist there" (e.g. no price for
  the token). The pool surfaces it verbatim instead of a generic
  mapping failure.
- For `transport: "http"`, implement `buildHttpRequest` instead of
  `mapRequest`: it returns the GET path and query, a list of
  sequential steps, `{ unservable: field }` when the params are
  valid but this upstream cannot represent them (the item regroups
  to another provider), or `undefined` for invalid params.
- For `transport: "jsonrpc"` translations that need more than one
  upstream call, implement `buildRpcPlan` instead of `mapRequest`:
  it returns one step or a list of sequential steps, where a step is
  `{ method, params }` or a function of the previous step results
  returning the next step, `{ unservable: field }`, or
  `{ done: true }` to end the plan early; `undefined` still means
  invalid params. Steps run as single-object POSTs inside one key
  attempt, each classified like a normal item — a step's domain
  error or capability mismatch ends the item, a key-level signal
  (rate limit, server error, misconfiguration) aborts the attempt
  for the next key, restarting from step 1. `mapResponse` receives
  the step results as an array in step order (shorter when the plan
  ended early). Every step is charged: fixed steps under their own
  method name, function steps under the translation's `upstream`
  name. Use a one-step plan when the translation needs the
  `{ unservable }` regroup that `mapRequest` cannot express.
- A method is only advertised when its upstream method is itself
  covered by the configured method patterns.

## Wiring the provider into the gateway

Adding a provider package is not yet drop-in: the gateway keeps an
explicit map from package name to component. Wire a new provider
in four places:

1. `apps/gateway/package.json` — add `"@kiseki/drpc":
   "workspace:*"` to `dependencies`.
2. `apps/gateway/src/config.ts` — add the import and an entry in
   `PLUGIN_COMPONENTS`: `"@kiseki/drpc": DrpcProvider`.
3. `tsconfig.base.json` (`paths`) and `vitest.config.ts`
   (`resolve.alias`) — add `"@kiseki/drpc"` pointing at
   `packages/providers/drpc/src/index.ts`, so typecheck and tests
   resolve the workspace source.
4. `apps/gateway/tsconfig.build.json` (`paths`) — the same, pointing
   at `packages/providers/drpc/dist/index.d.ts` for the build.

Then run `pnpm install`, `pnpm typecheck`, and `pnpm test`.

## Using it

Add the plugin entry to `kiseki.yaml`:

```yaml
plugins:
  - package: "@kiseki/drpc"
    config:
      apikeys: ["${DRPC_KEY}"]
      chains: ["ethereum", "base"]
```

## Testing

`@kiseki/testkit` has the conformance helpers every provider test
uses:

- `makeTestDeps(fetchImpl?)` — engine dependencies backed by a fake
  `fetch`.
- `smokeAdapter(adapter, deps)` — the adapter answers a basic call.
- `checkTranslation(translation, cases)` — each case's canonical
  params map and the mapped response parses against the canonical
  schema.
- `checkTranslationRejects(translation, cases)` — invalid params
  are rejected, not mapped.
- `assertTranslationAbsent(translations, method)` — pins that a
  provider deliberately does **not** serve a method (e.g. when its
  upstream data would be wrong).

Write the conformance tests first, from fixtures copied from the
real upstream responses — a translation that only passes on invented
payloads will fail on the first real call.
