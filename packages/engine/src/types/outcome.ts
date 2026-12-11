/**
 * Outcome taxonomy — the ONLY thing the router sees from an upstream package.
 *
 * The router reacts to `kind`, never to raw provider errors.
 */

import type { CapabilityCap } from "../capsig.js"
import type { JsonRpcError } from "./jsonrpc.js"

export type Entry =
  | { originalIndex: number; ok: true; result: unknown }
  | { originalIndex: number; ok: false; error: JsonRpcError; final: boolean }

/**
 * An item that the upstream turned out not to be able to serve, despite the
 * static capability matrix claiming otherwise.
 *
 * `providerError` is the original provider error and becomes the final answer if
 * no further upstream is left to try: the original error is passed through
 * verbatim.
 *
 * `cap: "params"` is the exception: the item regroups because of its parameters,
 * not because the instance lacks the method, so no runtime note is recorded
 * for it (capsig.ts).
 */
export type UnsupportedItem = {
  originalIndex: number
  method: string
  cap: CapabilityCap
  providerError: JsonRpcError
}

export type ProviderOutcome =
  | { kind: "success"; entries: Entry[]; unsupportedItems?: UnsupportedItem[] }
  /** Every item is a genuine node answer (revert, nonce too low, …). Final. */
  | { kind: "domain_error"; entries: Entry[] }
  /** Every item mismatched this upstream's real capability. Regroup them. */
  | { kind: "unsupported"; items: UnsupportedItem[] }
  | { kind: "rate_limited"; retryAtMs: number }
  | { kind: "sick"; retryAtMs: number }
  /**
   * Every apikey of this instance is cooling down because the gateway rejected it
   * (401/403, or a 4xx that was not a JSON-RPC answer). That is a configuration
   * problem, not capacity and not health: the router moves on without parking the
   * provider, and answers `-32008` when nothing else is left.
   */
  | { kind: "misconfigured"; status?: number }
  /** Broadcast state unknown (sendRaw). Stops BOTH levels: the transaction may already have reached the node, so it must never be re-sent. */
  | { kind: "ambiguous" }
