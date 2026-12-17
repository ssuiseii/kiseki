/**
 * Canonical namespace: `kiseki_getInternalTransactionsByTransaction`
 * from `trace_transaction` (Parity trace format).
 *
 * The mapping rules were proven against the incumbent explorer
 * translation on a real transaction (16 internal transactions, field
 * for field, gas limits included):
 *
 *  - The root trace (`traceAddress: []`) is the transaction itself,
 *    not an internal transaction: dropped.
 *  - Precompile frames are dropped. The explorer list never contains
 *    them, while geth-style tracers emit them; Parity traces from
 *    this provider do not carry them either, but the drop is applied
 *    anyway so the rule does not depend on which node software
 *    answered. The precompile set is the numeric addresses 0x01–0x11,
 *    the BSC range 0x64–0x6f, and 0x100.
 *  - `index` numbers the kept frames from 1 in depth-first order:
 *    the explorer numbers the root call 0 and returns internal
 *    transactions from 1, contiguously. Mirroring that numbering is
 *    what makes the same transaction produce the same canonical list
 *    from every provider.
 *  - A creation trace maps to `to: null` with `createdContract` from
 *    `result.address` (absent when the creation failed, so a failed
 *    creation reports `createdContract: null`). The type is the
 *    creation method (`create` / `create2`). A `suicide` trace maps
 *    to `selfdestruct` with the refund address as `to`.
 *  - `success` is always `true` and `error` always `null`, matching
 *    the explorer translation exactly. The explorer API reports
 *    `success: true` and `error: null` for every internal
 *    transaction, including frames the trace proves reverted
 *    (measured on three transactions, 108 internal transactions,
 *    including a failed transaction and an out-of-gas frame): its
 *    two fields carry no frame information. The canonical contract
 *    is that the same request returns the identical response from
 *    every upstream, and that rule outranks frame-level error
 *    fidelity — so frame errors are intentionally not surfaced
 *    here, and a reverted internal call reports `success: true`,
 *    `error: null` exactly as an explorer-served response does.
 *    Frame success still decides `createdContract` (a failed
 *    creation has no created contract, in the explorer's data and
 *    here alike), because that field's identity does depend on it.
 *
 * Paging is local: one `trace_transaction` call returns the whole
 * list, sorted newest-first, then sliced. The cursor is a namespaced
 * offset (`tatum-internal-by-transaction:<offset>`); a cursor from
 * another provider regroups to its issuer (`{ unservable }`) instead
 * of being misread as an offset here. The page-size guard mirrors
 * the explorer translation: more than 50 is invalid params, rejected
 * rather than clamped.
 *
 * A missing transaction answers `result: null` upstream. That is the
 * same fact an explorer reports as HTTP 404, so it raises the same
 * canonical domain error the explorer path produces (code -32603,
 * message `Not found`) instead of an empty list — an empty list
 * would claim the transaction exists and moved nothing.
 */

import {
  CanonicalDomainError,
  canonicalAddress,
  canonicalHexQuantity,
  parseCanonicalParams,
  sortCanonicalNewestFirst,
  tokenAmountFromRaw,
  type MethodTranslation,
} from "@kiseki/engine"
import { z } from "zod"

/* -------------------------------------------------------------------------- */
/* Upstream payload validation                                                 */
/* -------------------------------------------------------------------------- */

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte address")
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte hash")
const hexQuantity = z.string().regex(/^0x[0-9a-fA-F]+$/, "expected a hex quantity")

/**
 * One Parity trace. Permissive about fields the canonical shape drops
 * (`input`, `output`, `subtraces`, `blockHash`) and strict about the
 * ones it keeps, so a shape change surfaces as a mapping failure
 * instead of a silently wrong list.
 */
const parityTraceSchema = z.object({
  type: z.string().min(1),
  traceAddress: z.array(z.number().int().min(0)),
  action: z.object({
    from: address.optional(),
    to: address.optional(),
    // Suicide traces name the beneficiary `refundAddress` on some
    // clients and `to` on others; both spellings are read.
    refundAddress: address.optional(),
    value: hexQuantity.optional(),
    gas: hexQuantity.optional(),
    callType: z.string().min(1).optional(),
    creationMethod: z.string().min(1).optional(),
  }),
  result: z
    .object({
      address: address.optional(),
      gasUsed: hexQuantity.optional(),
    })
    .optional(),
  error: z.string().min(1).optional(),
  blockNumber: z.number().int().min(0).optional(),
  transactionHash: hash.optional(),
  transactionPosition: z.number().int().min(0).optional(),
})

type ParityTrace = z.infer<typeof parityTraceSchema>

/* -------------------------------------------------------------------------- */
/* Normalization                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Is this address an EVM precompile? The canonical set: the standard
 * precompiles 0x01–0x11, the BSC range 0x64–0x6f, and 0x100. Only
 * call-type frames can target a precompile, so the drop applies to
 * those; a selfdestruct beneficiary at a precompile address is a
 * value transfer, not a precompile call, and stays.
 */
const isPrecompileAddress = (value: string): boolean => {
  const numeric = BigInt(value)
  return (numeric >= 1n && numeric <= 0x11n) || (numeric >= 0x64n && numeric <= 0x6fn) || numeric === 0x100n
}

const CALL_TYPES: ReadonlySet<string> = new Set([
  "call",
  "callcode",
  "delegatecall",
  "staticcall",
])

/** The canonical not-found error, byte-identical to the explorer path. */
const transactionNotFound = (): CanonicalDomainError =>
  new CanonicalDomainError({
    code: -32603,
    message: "Not found",
    data: { message: "Not found" },
  })

/* -------------------------------------------------------------------------- */
/* Paging                                                                      */
/* -------------------------------------------------------------------------- */

/** The explorer serves 50 per page; the trace routes mirror that bound. */
const MAX_PAGE_SIZE = 50
const DEFAULT_PAGE_SIZE = 50
const CURSOR_NAMESPACE = "tatum-internal-by-transaction"

/**
 * Reject a page size above the canonical page bound. Reject rather
 * than clamp: silently trimming the request would misrepresent what
 * the client asked for.
 */
const pageSizeGuard = (pageSize: number | undefined): boolean =>
  pageSize === undefined || pageSize <= MAX_PAGE_SIZE

/**
 * Decode a canonical `nextPage` into a list offset. `undefined` /
 * `null` is the first page (offset 0); a cursor in this provider's
 * namespace carries its offset; anything else was issued by another
 * provider (or by nobody) and returns `null` so the item regroups
 * instead of misreading a foreign cursor as an offset.
 */
const cursorOffset = (nextPage: string | null | undefined): number | null => {
  if (nextPage === undefined || nextPage === null) return 0
  const match = new RegExp(`^${CURSOR_NAMESPACE}:(\\d+)$`).exec(nextPage)
  if (match === null) return null
  return Number.parseInt(match[1]!, 10)
}

/* -------------------------------------------------------------------------- */
/* Mapping                                                                     */
/* -------------------------------------------------------------------------- */

type CanonicalInternalTransaction = {
  transactionHash: string
  blockNumber: string
  transactionIndex: number
  index: number
  from: string
  to: string | null
  createdContract: string | null
  value: { value: string; valueRaw: string }
  gasLimit: string
  type: string
  success: boolean
  error: string | null
}

const mapParityTrace = (
  trace: ParityTrace,
  index: number,
): CanonicalInternalTransaction | undefined => {
  // Reward traces belong to blocks, not transactions; trace_transaction
  // never returns them, but a trace without a transaction hash cannot
  // be placed in this list either way.
  if (trace.type === "reward" || trace.transactionHash === undefined) return undefined
  // The root trace is the transaction itself.
  if (trace.traceAddress.length === 0) return undefined

  const isCreate = trace.type === "create"
  const isSuicide = trace.type === "suicide"
  const callType = (trace.action.callType ?? trace.type).toLowerCase()
  if (!isCreate && !isSuicide && CALL_TYPES.has(callType)) {
    const to = trace.action.to
    if (to !== undefined && isPrecompileAddress(to)) return undefined
  }

  if (
    trace.action.from === undefined ||
    trace.blockNumber === undefined ||
    trace.transactionPosition === undefined
  ) {
    throw new Error("parity trace is missing from, blockNumber, or transactionPosition")
  }

  // Frame success decides only whether a creation produced a
  // contract; the canonical success/error fields match the explorer
  // translation unconditionally (see the file header).
  const frameSucceeded = trace.error === undefined
  let to: string | null
  let createdContract: string | null = null
  if (isCreate) {
    to = null
    createdContract =
      frameSucceeded && trace.result?.address !== undefined
        ? canonicalAddress(trace.result.address)
        : null
  } else {
    const target = trace.action.to ?? trace.action.refundAddress
    if (target === undefined) {
      throw new Error("parity trace is missing its target address")
    }
    to = canonicalAddress(target)
  }

  return {
    transactionHash: trace.transactionHash.toLowerCase(),
    blockNumber: `0x${trace.blockNumber.toString(16)}`,
    transactionIndex: trace.transactionPosition,
    index,
    from: canonicalAddress(trace.action.from),
    to,
    createdContract,
    value: tokenAmountFromRaw(trace.action.value ?? "0x0"),
    gasLimit: canonicalHexQuantity(trace.action.gas ?? "0x0"),
    type: isCreate
      ? (trace.action.creationMethod ?? "create").toLowerCase()
      : isSuicide
        ? "selfdestruct"
        : callType,
    // Canonical success/error match the explorer translation
    // unconditionally; frame errors are not surfaced (file header).
    success: true,
    error: null,
  }
}

/**
 * Depth-first order by `traceAddress`: lexicographic comparison of the
 * address arrays is exactly pre-order traversal (a parent precedes its
 * children, siblings in call order). The upstream already answers in
 * this order; sorting anyway makes the index assignment depend on the
 * addresses, not on the upstream's list order.
 */
const compareTraceAddress = (a: ParityTrace, b: ParityTrace): number => {
  const shared = Math.min(a.traceAddress.length, b.traceAddress.length)
  for (let i = 0; i < shared; i++) {
    if (a.traceAddress[i] !== b.traceAddress[i]) return a.traceAddress[i]! - b.traceAddress[i]!
  }
  return a.traceAddress.length - b.traceAddress.length
}

/** Parity traces → the full canonical list, newest-first, unpaged. */
const mapParityTraces = (traces: ParityTrace[]): CanonicalInternalTransaction[] => {
  const items: CanonicalInternalTransaction[] = []
  for (const trace of [...traces].sort(compareTraceAddress)) {
    const mapped = mapParityTrace(trace, items.length + 1)
    if (mapped !== undefined) items.push(mapped)
  }
  return sortCanonicalNewestFirst(items)
}

export const TATUM_TRANSLATIONS: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getInternalTransactionsByTransaction",
    upstream: "trace_transaction",
    buildRpcPlan: (params) => {
      const parsed = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (parsed === undefined) return undefined
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      if (cursorOffset(parsed.nextPage) === null) return { unservable: "nextPage" }
      return { method: "trace_transaction", params: [parsed.transactionHash] }
    },
    mapResponse: (result, params, chain) => {
      const parsed = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (parsed === undefined) throw new Error("missing canonical params")
      const offset = cursorOffset(parsed.nextPage)
      if (offset === null) throw new Error("foreign cursor reached mapResponse")

      // Plan results arrive as an array in step order; this plan has
      // one step.
      const results = result as unknown[]
      const traces = results[0]
      // `null` (and an empty list, which no real transaction produces:
      // the root trace is always present) is a transaction this
      // upstream does not know.
      if (traces === null || traces === undefined) throw transactionNotFound()
      const parsedTraces = z.array(parityTraceSchema).parse(traces)
      if (parsedTraces.length === 0) throw transactionNotFound()

      const all = mapParityTraces(parsedTraces)
      const pageSize = parsed.pageSize ?? DEFAULT_PAGE_SIZE
      const page = all.slice(offset, offset + pageSize)
      const nextOffset = offset + pageSize
      return {
        chain,
        transactionHash: parsed.transactionHash,
        internalTransactions: page,
        nextPage: nextOffset < all.length ? `${CURSOR_NAMESPACE}:${nextOffset}` : null,
      }
    },
  },
]
