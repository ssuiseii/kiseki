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
  dispatchGetLogs,
  type ChunkCandidate,
  type JsonRpcId,
  type KisekiEngine,
} from "@kiseki/engine"
import type { GatewayConfig } from "./config.js"

const ERROR_UNAUTHORIZED = -32000
const ERROR_INVALID_REQUEST = -32600
const ERROR_METHOD_UNSUPPORTED = -32601
const ERROR_NO_PROVIDER = -32006
const ERROR_RATE_LIMITED = -32005
const ERROR_MISCONFIGURED = -32008
const ERROR_AMBIGUOUS = -32007

/** Archive is assumed when the range starts more than 128 blocks back. */
const ARCHIVE_DEPTH_BLOCKS = 128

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

function matchesMethod(patterns: readonly string[], method: string): boolean {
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

function buildCandidates(engine: KisekiEngine, chain: string, needsArchive: boolean): ChunkCandidate[] {
  const candidates: ChunkCandidate[] = []
  for (const provider of engine.registry.forChain(chain)) {
    const adapter = engine.adapter(provider.name)
    if (adapter === undefined) continue
    const capability = adapter.capability()
    if (!matchesMethod(capability.methods, "eth_getLogs")) continue
    if (needsArchive && !capability.archive) continue
    candidates.push({
      name: provider.name,
      adapter,
      profile: engine.registry.limitProfileFor(provider.name, "eth_getLogs") ?? null,
    })
  }
  return candidates
}

async function fetchHeadBlock(
  engine: KisekiEngine,
  chain: string,
  id: JsonRpcId,
): Promise<{ ok: true; head: number } | { ok: false; response: Response }> {
  const candidates = buildCandidates(engine, chain, false)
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
        if (Number.isSafeInteger(head)) return { ok: true, head }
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
    response: jsonRpcError(id, ERROR_NO_PROVIDER, "no healthy provider", { chain, method: "eth_blockNumber" }),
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
  if (fromBlock === "latest" || toBlock === "latest") {
    const head = await fetchHeadBlock(engine, chain, id)
    if (!head.ok) return head.response
    if (fromBlock === "latest") fromBlock = head.head
    if (toBlock === "latest") toBlock = head.head
  }
  if (fromBlock > toBlock) {
    return jsonRpcError(id, -32602, "invalid params", {
      chain,
      method: "eth_getLogs",
      reason: "fromBlock is after toBlock",
    })
  }
  // Pre-flight: no configured provider covers eth_getLogs on this chain
  // at all (archive is not part of this check — a provider that covers
  // the method but not archive is a different failure, handled by the
  // dispatcher). No upstream call, no quota charged.
  if (buildCandidates(engine, chain, false).length === 0) {
    return jsonRpcError(id, ERROR_METHOD_UNSUPPORTED, "method not supported by any configured upstream", {
      chain,
      method: "eth_getLogs",
      cap: "method",
    })
  }
  // Archive when the range reaches more than 128 blocks back from its own
  // end: for a range ending at head that is exactly the archive boundary,
  // and for any older range it is conservative (never wrong, only stricter).
  const needsArchive = toBlock - fromBlock > ARCHIVE_DEPTH_BLOCKS
  const result = await dispatchGetLogs({
    chain,
    filter: raw,
    fromBlock,
    toBlock,
    needsArchive,
    candidates: buildCandidates(engine, chain, needsArchive),
    timeoutMs: 10_000,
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
      const handled = await handleGetLogs(engine, chain, id, params)
      if (handled !== null) return handled
    }
    const providers = engine.registry.forChain(chain)
    const adapter = providers
      .map((provider) => engine.adapter(provider.name))
      .find((candidate) => {
        if (candidate === undefined) return false
        return matchesMethod(candidate.capability().methods, method)
      })
    if (adapter === undefined) {
      return jsonRpcError(id, ERROR_METHOD_UNSUPPORTED, "method not supported by any configured upstream", {
        chain,
        method,
        cap: "method",
      })
    }
    const outcome = await adapter.attempt(
      {
        chain,
        items: [{ originalIndex: 0, id, method, params, historical: false }],
        needsArchive: false,
        idempotency: method === "eth_sendRawTransaction" ? "NON_IDEMPOTENT" : "READ",
        timeoutMs: 10_000,
      },
      { attempt: 0, logger: engine.logger, now: () => Date.now() },
    )
    switch (outcome.kind) {
      case "success":
      case "domain_error": {
        const entry = outcome.entries[0]
        if (entry === undefined) return jsonRpcError(id, ERROR_NO_PROVIDER, "no healthy provider")
        return entry.ok
          ? Response.json({ jsonrpc: "2.0", id, result: entry.result })
          : jsonRpcError(id, entry.error.code, entry.error.message, entry.error.data)
      }
      case "rate_limited":
        return jsonRpcError(id, ERROR_RATE_LIMITED, "all providers rate-limited")
      case "sick":
        return jsonRpcError(id, ERROR_NO_PROVIDER, "no healthy provider")
      case "misconfigured":
        return jsonRpcError(id, ERROR_MISCONFIGURED, "provider is misconfigured")
      case "unsupported":
        return jsonRpcError(id, ERROR_NO_PROVIDER, "no healthy provider", { chain, method })
      case "ambiguous":
        return jsonRpcError(id, ERROR_AMBIGUOUS, "broadcast state unknown")
    }
  })

  return app
}
