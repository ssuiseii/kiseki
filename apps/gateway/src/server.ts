/**
 * HTTP surface for the gateway (Hono on Node — no Bun.serve anywhere).
 *
 * Routes, in order (order is part of the contract, as in the Bun repo):
 *   GET  /healthz  → 200, no auth
 *   GET  /metrics  → TODO: Prometheus scrape (stub for now)
 *   POST /*        → auth → chain → pipeline
 *
 * Auth before chain resolution is deliberate: an unknown chain with bad
 * credentials answers 401, not 404.
 *
 * The pipeline has two paths. `eth_getLogs` with a numeric range (or
 * `earliest`/`latest`) goes through the engine's chunked dispatcher:
 * planner → parallel per-provider chunks → merged, sorted, deduped
 * answer. Everything else — and `eth_getLogs` with a `safe`,
 * `finalized`, or `pending` tag — takes the minimal single-attempt path:
 * one attempt at the first adapter whose capability covers the method.
 * Grouping, regroup, and the full router are follow-up work.
 *
 * Pre-flight (Bun repo, confirmed 6 Dec 2026): a method no configured
 * provider covers on the chain is rejected with -32601 ("method not
 * supported by any configured upstream", data {chain, method, cap})
 * before any upstream call and before any quota is charged. -32006
 * ("no healthy provider") is only for providers that cover the method
 * but are all sick, unsupported, or down — retryable, unlike -32601.
 */

import { createHash } from "node:crypto"
import { Hono } from "hono"
import {
  capabilityCovers,
  DEFAULT_UNMEASURED_DEPTH,
  dispatchGetLogs,
  isDepthEligible,
  type ChunkCandidate,
  type JsonRpcId,
  type KisekiEngine,
  type ProviderAdapter,
} from "@kiseki/engine"
import type { GatewayConfig } from "./config.js"

const ERROR_UNAUTHORIZED = -32000
const ERROR_INVALID_REQUEST = -32600
const ERROR_METHOD_UNSUPPORTED = -32601
const ERROR_NO_PROVIDER = -32006
const ERROR_RATE_LIMITED = -32005
const ERROR_MISCONFIGURED = -32008
const ERROR_AMBIGUOUS = -32007

/**
 * Error messages name the method and the chain in the message itself,
 * not only in `data`: a client (often an agent) reading just the
 * message must be able to tell what is unsupported, where, and whether
 * retrying can help. Codes and `data` stay stable for programmatic
 * handling.
 */
const methodUnsupportedMessage = (method: string, chain: string): string =>
  `${method} is not supported on ${chain}`
const noHealthyProviderMessage = (method: string, chain: string): string =>
  `no healthy provider for ${method} on ${chain} right now`
const paramsUnsupportedMessage = (method: string, chain: string, details: string[]): string =>
  details.length === 0
    ? `${method} with these params is not supported on ${chain}`
    : `${method} with the ${details.join(" / ")} ${details.length === 1 ? "param" : "params"} is not supported on ${chain}`

/**
 * Head cache: archive eligibility needs the chain head
 * (`head - fromBlock <= depth`), and the head barely moves within 2
 * seconds, so one `eth_blockNumber` serves every `eth_getLogs` in
 * that window instead of one per request.
 */
const HEAD_CACHE_TTL_MS = 2_000

type HeadCacheEntry = { head: number; fetchedAtMs: number }

type AuthKeys = { label: string; tokenDigest: string }[]

function buildAuthKeys(config: GatewayConfig): AuthKeys {
  return config.server.auth.keys.map((key) => ({
    label: key.label,
    tokenDigest: createHash("sha256").update(key.token).digest("hex"),
  }))
}

// Path-key auth only (Veliona, 7 Dec 2026): POST /{chain}/{key}. No Bearer
// channel — the old repo's second channel was deliberately dropped here.
function authenticate(keys: AuthKeys, request: Request): string | undefined {
  const url = new URL(request.url)
  const segments = url.pathname.split("/").filter((part) => part !== "")
  const pathKey = segments.length > 1 ? segments[1] : undefined
  if (pathKey === undefined) return undefined
  const digest = createHash("sha256").update(pathKey).digest("hex")
  return keys.find((key) => key.tokenDigest === digest)?.label
}

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } },
    { status: 200 },
  )
}

function matchesMethod(
  patterns: readonly string[],
  method: string,
  excluded: readonly string[] = [],
): boolean {
  // An exclusion always wins over a wildcard inclusion.
  if (
    excluded.some((pattern) =>
      pattern.endsWith("*") ? method.startsWith(pattern.slice(0, -1)) : pattern === method,
    )
  ) {
    return false
  }
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? method.startsWith(pattern.slice(0, -1)) : pattern === method,
  )
}

/** A block tag the dispatcher cannot chunk: it needs provider state, not a number. */
function isUnchunkableTag(value: unknown): boolean {
  return value === "safe" || value === "finalized" || value === "pending"
}

function parseBlockTag(value: unknown): { ok: true; block: number | "latest" } | { ok: false } {
  if (value === undefined) return { ok: true, block: "latest" }
  if (value === "earliest") return { ok: true, block: 0 }
  if (value === "latest") return { ok: true, block: "latest" }
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) {
    const block = Number.parseInt(value, 16)
    return Number.isSafeInteger(block) ? { ok: true, block } : { ok: false }
  }
  return { ok: false }
}

/**
 * State methods whose block parameter makes the request historical,
 * and the parameter's index: a request for an old block needs archive
 * depth from the provider, judged from the chain head. A `latest`
 * block (or a missing one, which defaults to latest) needs no depth.
 * Tags that name a state rather than a number (`safe`, `finalized`,
 * `pending`) do not parse as a block and are treated as latest here.
 */
const STATE_BLOCK_PARAM: Readonly<Record<string, number>> = {
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_getStorageAt: 2,
  eth_call: 1,
  eth_getBlockByNumber: 0,
  // eth_getProof params are [address, storageKeys, block]: the block
  // sits at index 2. Proof depth is judged by the provider's
  // per-method profile when one is declared — several providers
  // serve proofs only about 128 blocks back while their state depth
  // reaches genesis — so the profile takes precedence over the
  // instance depth in the selection below.
  eth_getProof: 2,
}

/**
 * Per-attempt timeout for a single-attempt request. Thirty seconds
 * matches the chunked dispatcher's own default: some upstreams
 * answer slowly by design (a retrying gateway can take about
 * fourteen seconds to surface an error, and a historical proof
 * about thirteen), and a ten-second cap cut those answers off
 * mid-flight, classifying a servable request as a timeout.
 */
const SINGLE_ATTEMPT_TIMEOUT_MS = 30_000

/**
 * Group deadline for one chunked `eth_getLogs` dispatch. The
 * dispatcher bounds a chunk's wait for a ready provider at thirty
 * seconds, and that wait is itself bounded by this deadline, so a
 * deadline under the wait budget silently truncates the wait: a
 * sole rate-limited provider whose bucket refills inside the wait
 * budget would still fail the request. Ninety seconds covers a
 * slow first attempt, the full thirty-second bounded wait, and a
 * retry attempt, with headroom; chunks run in parallel inside the
 * one deadline. The dispatcher's call and log ceilings still bound
 * how much work the deadline can be spent on.
 */
const GETLOGS_TIMEOUT_MS = 90_000

/**
 * Candidates for `eth_getLogs` on a chain, filtered by method coverage
 * (minus exclusions) and by archive depth: a provider serves this
 * range only when `head - fromBlock <= logsDepth`. With `head === null`
 * (head unknown, e.g. while fetching it) depth cannot be judged and
 * every method-covering provider is a candidate.
 *
 * Runtime capability notes are applied too, unless `applyNotes` is
 * false: an instance already proven unable to serve `eth_getLogs`, or
 * proven unable to serve history when this range is historical, is
 * skipped instead of re-learning the mismatch. The static pre-flight
 * check and the head fetch pass false — the pre-flight answers a
 * static question (is the method covered at all), and the head fetch
 * asks for `eth_blockNumber`, which an `eth_getLogs` note says
 * nothing about.
 */
function buildCandidates(
  engine: KisekiEngine,
  chain: string,
  head: number | null,
  fromBlock: number,
  applyNotes = true,
): ChunkCandidate[] {
  const candidates: ChunkCandidate[] = []
  for (const provider of engine.registry.forChain(chain)) {
    const adapter = engine.adapter(provider.name)
    if (adapter === undefined) continue
    const capability = adapter.capability()
    if (!matchesMethod(capability.methods, "eth_getLogs", capability.excludedMethods ?? [])) continue
    if (applyNotes) {
      if (engine.notes.hasMethodNote(provider.name, "eth_getLogs")) continue
      if (
        head !== null &&
        head - fromBlock > DEFAULT_UNMEASURED_DEPTH &&
        engine.notes.isArchiveDisabled(provider.name)
      ) {
        continue
      }
    }
    const profile = engine.registry.limitProfileFor(provider.name, "eth_getLogs") ?? null
    const depth = profile?.logsDepth ?? capability.logsDepth
    if (!isDepthEligible(depth, head, fromBlock)) continue
    candidates.push({ name: provider.name, adapter, profile })
  }
  return candidates
}

async function fetchHeadBlock(
  engine: KisekiEngine,
  chain: string,
  id: JsonRpcId,
  headCache: Map<string, HeadCacheEntry>,
): Promise<{ ok: true; head: number } | { ok: false; response: Response }> {
  const cached = headCache.get(chain)
  if (cached !== undefined && Date.now() - cached.fetchedAtMs < HEAD_CACHE_TTL_MS) {
    return { ok: true, head: cached.head }
  }
  // Head itself is recent by definition: depth cannot disqualify a
  // provider from answering eth_blockNumber, so pass head null — and
  // pass notes off, because an eth_getLogs note says nothing about
  // eth_blockNumber. Providers proven unable to serve eth_blockNumber
  // itself are still skipped: asking them again would only re-learn
  // the mismatch.
  const candidates = buildCandidates(engine, chain, null, 0, false).filter(
    (candidate) => !engine.notes.hasMethodNote(candidate.name, "eth_blockNumber"),
  )
  for (const candidate of candidates) {
    if (candidate.adapter.weight() <= 0) continue
    const outcome = await candidate.adapter.attempt(
      {
        chain,
        items: [{ originalIndex: 0, id, method: "eth_blockNumber", params: [], historical: false }],
        needsArchive: false,
        idempotency: "READ",
        timeoutMs: 10_000,
      },
      { attempt: 0, logger: engine.logger, now: () => Date.now() },
    )
    if (outcome.kind === "success") {
      const entry = outcome.entries[0]
      if (entry !== undefined && entry.ok && typeof entry.result === "string") {
        const head = Number.parseInt(entry.result, 16)
        if (Number.isSafeInteger(head)) {
          headCache.set(chain, { head, fetchedAtMs: Date.now() })
          return { ok: true, head }
        }
      }
    }
    if (outcome.kind === "domain_error") {
      const entry = outcome.entries[0]
      if (entry !== undefined && !entry.ok) {
        return {
          ok: false,
          response: jsonRpcError(id, entry.error.code, entry.error.message, entry.error.data),
        }
      }
    }
    // rate_limited / sick / misconfigured / unsupported: try the next candidate.
  }
  return {
    ok: false,
    response: jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage("eth_blockNumber", chain), { chain, method: "eth_blockNumber" }),
  }
}

/**
 * Chunked `eth_getLogs`. Returns `null` when the request must fall back
 * to the single-attempt path (a `safe`/`finalized`/`pending` tag), and a
 * Response otherwise.
 */
async function handleGetLogs(
  engine: KisekiEngine,
  chain: string,
  id: JsonRpcId,
  params: unknown[],
  headCache: Map<string, HeadCacheEntry>,
): Promise<Response | null> {
  const filter = params[0]
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    return jsonRpcError(id, -32602, "invalid params", {
      chain,
      method: "eth_getLogs",
      reason: "filter must be an object",
    })
  }
  const raw = filter as Record<string, unknown>
  if (isUnchunkableTag(raw.fromBlock) || isUnchunkableTag(raw.toBlock)) return null
  const from = parseBlockTag(raw.fromBlock === undefined ? "earliest" : raw.fromBlock)
  const to = parseBlockTag(raw.toBlock)
  if (!from.ok || !to.ok) {
    return jsonRpcError(id, -32602, "invalid params", {
      chain,
      method: "eth_getLogs",
      reason: "fromBlock/toBlock must be a hex number, earliest, or latest",
    })
  }
  let fromBlock = from.block
  let toBlock = to.block
  // Pre-flight, before any upstream call (and before the head fetch,
  // which would fail -32006 on an uncovered chain and hide this):
  // no configured provider covers eth_getLogs on this chain at all.
  // Depth is ignored here (head null) — a provider that covers the
  // method but whose depth does not reach fromBlock is a different
  // failure, handled by the dispatcher (-32006), not this check.
  // Notes are ignored here too: this answers the static question of
  // whether the method is covered at all, and a runtime note does not
  // change what is configured.
  if (buildCandidates(engine, chain, null, 0, false).length === 0) {
    return jsonRpcError(id, ERROR_METHOD_UNSUPPORTED, methodUnsupportedMessage("eth_getLogs", chain), {
      chain,
      method: "eth_getLogs",
      cap: "method",
    })
  }
  // Archive eligibility needs the head: it is judged from how far
  // fromBlock sits behind the head, not from the range width, so an
  // old-but-narrow range is not wrongly sent to a non-archive provider.
  // The head is fetched once and cached for 2s per chain.
  const headResult = await fetchHeadBlock(engine, chain, id, headCache)
  if (!headResult.ok) return headResult.response
  const head = headResult.head
  if (fromBlock === "latest") fromBlock = head
  if (toBlock === "latest") toBlock = head
  // A toBlock past the head is pinned to the head here, before the
  // range check, so the check judges the range that will actually be
  // served: a fromBlock past the head fails here, with this error,
  // instead of reaching the dispatcher with a negative range. The
  // dispatcher pins again for its direct callers.
  if (toBlock > head) toBlock = head
  if (fromBlock > toBlock) {
    return jsonRpcError(id, -32602, "invalid params", {
      chain,
      method: "eth_getLogs",
      reason: "fromBlock is after toBlock",
    })
  }
  const candidates = buildCandidates(engine, chain, head, fromBlock)
  const result = await dispatchGetLogs({
    chain,
    filter: raw,
    fromBlock,
    toBlock,
    head,
    candidates,
    timeoutMs: GETLOGS_TIMEOUT_MS,
    logger: engine.logger,
  })
  if (result.ok) return Response.json({ jsonrpc: "2.0", id, result: result.logs })
  if (result.error.code === ERROR_RATE_LIMITED) {
    const retryAfterSeconds = Math.ceil((result.retryAfterMs ?? 500) / 1000)
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: result.error.code, message: result.error.message, data: result.error.data },
      }),
      {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": String(retryAfterSeconds) },
      },
    )
  }
  return jsonRpcError(id, result.error.code, result.error.message, result.error.data)
}

export function createApp(engine: KisekiEngine, config: GatewayConfig): Hono {
  const app = new Hono()
  const authKeys = buildAuthKeys(config)
  const headCache = new Map<string, HeadCacheEntry>()

  app.get("/healthz", (c) => c.json({ ok: true }))

  app.get("/metrics", (c) => c.text("# kiseki gateway scaffold: metrics not wired yet\n"))

  app.post("/*", async (c) => {
    const label = authenticate(authKeys, c.req.raw)
    if (label === undefined) {
      return jsonRpcError(null, ERROR_UNAUTHORIZED, "unauthorized", { reason: "bad credentials" })
    }
    const segments = new URL(c.req.url).pathname.split("/").filter((part) => part !== "")
    const chain = segments[0]
    if (chain === undefined) return jsonRpcError(null, ERROR_INVALID_REQUEST, "invalid request")
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return jsonRpcError(null, ERROR_INVALID_REQUEST, "invalid request")
    }
    const request = body as { id?: unknown; method?: unknown; params?: unknown }
    if (typeof request !== "object" || request === null || typeof request.method !== "string") {
      return jsonRpcError(null, ERROR_INVALID_REQUEST, "invalid request")
    }
    const method = request.method
    const id = (request.id ?? null) as JsonRpcId
    const params = Array.isArray(request.params) ? request.params : []
    if (method === "eth_getLogs") {
      const handled = await handleGetLogs(engine, chain, id, params, headCache)
      if (handled !== null) return handled
    }
    // Single-attempt path. Providers are selected in two steps so a
    // historical state read gets the same depth enforcement as the
    // chunked path: method coverage alone is not enough, because a
    // provider that claims a method but whose archive depth does not
    // reach the requested block would only fail after the call — the
    // pool would classify its prune error as a capability mismatch
    // and answer -32006, having already spent the upstream call.
    // Depth is judged here, before any call for the requested method,
    // from the chain head (one eth_blockNumber, cached 2s per chain).
    const covering: { name: string; adapter: ProviderAdapter }[] = []
    for (const provider of engine.registry.forChain(chain)) {
      const candidate = engine.adapter(provider.name)
      if (candidate === undefined) continue
      const capability = candidate.capability()
      if (!matchesMethod(capability.methods, method, capability.excludedMethods ?? [])) continue
      covering.push({ name: provider.name, adapter: candidate })
    }
    if (covering.length === 0) {
      return jsonRpcError(id, ERROR_METHOD_UNSUPPORTED, methodUnsupportedMessage(method, chain), {
        chain,
        method,
        cap: "method",
      })
    }
    // A block parameter turns a state read into a historical one.
    // Anything that is not a number or `earliest` — `latest`, a
    // missing parameter, an unparsable tag — needs no depth and takes
    // the selection below as-is.
    const blockIndex = STATE_BLOCK_PARAM[method]
    let historicalBlock: number | null = null
    if (blockIndex !== undefined) {
      const parsed = parseBlockTag(params[blockIndex])
      if (parsed.ok && parsed.block !== "latest") historicalBlock = parsed.block
    }
    // Runtime capability notes: skip an instance already proven
    // unable to serve this method, or proven unable to serve history
    // when this request is historical.
    let eligible = covering.filter(
      ({ name }) =>
        !engine.notes.hasMethodNote(name, method) &&
        !(historicalBlock !== null && engine.notes.isArchiveDisabled(name)),
    )
    let head: number | null = null
    if (historicalBlock !== null) {
      if (eligible.length === 0) {
        return jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage(method, chain), { chain, method })
      }
      const headResult = await fetchHeadBlock(engine, chain, id, headCache)
      if (!headResult.ok) return headResult.response
      head = headResult.head
      // The depth that applies is the method's declared profile when
      // the provider declares one, else the instance's state depth —
      // the same precedence the chunked path uses for logs depth.
      const depthEligible = eligible.filter(({ name, adapter }) => {
        const capability = adapter.capability()
        const profile = engine.registry.limitProfileFor(name, method)
        return capabilityCovers(
          {
            methods: capability.methods,
            excludedMethods: capability.excludedMethods,
            logsDepth: capability.logsDepth,
            stateDepth: profile?.stateDepth ?? capability.stateDepth,
          },
          [method],
          { head, fromBlock: historicalBlock, kind: "state" },
        )
      })
      if (depthEligible.length === 0) {
        return jsonRpcError(
          id,
          ERROR_NO_PROVIDER,
          `${method} at that block needs archive depth on ${chain} that no configured provider reaches`,
          { chain, method, cap: "archive" },
        )
      }
      eligible = depthEligible
    }
    const selected = eligible[0]
    if (selected === undefined) {
      return jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage(method, chain), { chain, method })
    }
    const adapter = selected.adapter
    const outcome = await adapter.attempt(
      {
        chain,
        items: [
          {
            originalIndex: 0,
            id,
            method,
            params,
            // The pool's capability classifier only maps a missing
            // block to an archive mismatch for historical items, so a
            // historical read must say so — a request at the head is
            // not historical, whatever its block parameter says.
            historical:
              historicalBlock !== null &&
              head !== null &&
              head - historicalBlock > DEFAULT_UNMEASURED_DEPTH,
          },
        ],
        needsArchive: false,
        idempotency: method === "eth_sendRawTransaction" ? "NON_IDEMPOTENT" : "READ",
        timeoutMs: SINGLE_ATTEMPT_TIMEOUT_MS,
      },
      { attempt: 0, logger: engine.logger, now: () => Date.now() },
    )
    switch (outcome.kind) {
      case "success":
      case "domain_error": {
        const entry = outcome.entries[0]
        if (entry === undefined) return jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage(method, chain), { chain, method })
        return entry.ok
          ? Response.json({ jsonrpc: "2.0", id, result: entry.result })
          : jsonRpcError(id, entry.error.code, entry.error.message, entry.error.data)
      }
      case "rate_limited":
        return jsonRpcError(id, ERROR_RATE_LIMITED, `all providers for ${method} on ${chain} are rate-limited`, { chain, method })
      case "sick":
        return jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage(method, chain), { chain, method })
      case "misconfigured":
        return jsonRpcError(id, ERROR_MISCONFIGURED, `providers for ${method} on ${chain} are misconfigured`, { chain, method })
      case "unsupported": {
        // Every provider regrouped this item: if the regroups were
        // about the params, say so — retrying cannot help. Otherwise
        // the providers that claim the method cannot serve it right
        // now, which a later retry may fix.
        const paramsOnly =
          outcome.items.length > 0 && outcome.items.every((item) => item.cap === "params")
        // Name the offending param(s): "these params" alone leaves the
        // caller guessing which field to change. Each regroup item's
        // provider error carries the field name in its data.detail.
        const details = [
          ...new Set(
            outcome.items.flatMap((item) => {
              const data = item.providerError.data
              return typeof data === "object" && data !== null && "detail" in data && typeof data.detail === "string"
                ? [data.detail]
                : []
            }),
          ),
        ]
        return paramsOnly
          ? jsonRpcError(id, ERROR_NO_PROVIDER, paramsUnsupportedMessage(method, chain, details), {
              chain,
              method,
              cap: "params",
              ...(details.length === 0 ? {} : { unsupportedParams: details }),
            })
          : jsonRpcError(id, ERROR_NO_PROVIDER, noHealthyProviderMessage(method, chain), {
              chain,
              method,
            })
      }
      case "ambiguous":
        return jsonRpcError(id, ERROR_AMBIGUOUS, "broadcast state unknown")
    }
  })

  return app
}
