/**
 * Canonical namespace: `kiseki_getInternalTransactionsByTransaction`,
 * served by two routes because the two chains run different node
 * software:
 *
 *  - Ethereum (reth): one `trace_transaction` call, Parity format.
 *  - BSC (geth fork, no `trace_*` namespace): a three-step plan —
 *    `eth_getTransactionByHash` for the transaction's block position,
 *    `debug_traceTransaction` with the `callTracer` for the frames,
 *    and `eth_getBlockByNumber` for the block timestamp. The plan
 *    ends early (`{ done: true }`) when the transaction is missing
 *    or still pending: there is nothing to trace, and the mapping
 *    raises the canonical not-found error instead of tracing a hash
 *    the node does not know.
 *
 * Both routes apply the same canonical rules, proven against the
 * incumbent explorer translation on a real transaction (16 internal
 * transactions, field for field, gas limits included):
 *
 *  - The root frame is the transaction itself, not an internal
 *    transaction: dropped. The trace root may be a creation frame
 *    (a contract-creation transaction has no internal transactions
 *    unless the constructor calls out).
 *  - Precompile frames are dropped. The explorer list never
 *    contains them; geth's `callTracer` emits them (an ecrecover
 *    frame at 0x01 in the proof transaction), while Parity traces
 *    do not. The drop is applied on both routes so the result does
 *    not depend on which node software answered. The precompile set
 *    is the numeric addresses 0x01–0x11, the BSC range 0x64–0x6f,
 *    and 0x100. Children of a dropped frame are still walked (a
 *    precompile has no children in practice, but the walk must not
 *    depend on that).
 *  - `index` numbers the kept frames from 1 in depth-first order:
 *    the explorer numbers the root call 0 and returns internal
 *    transactions from 1, contiguously. Mirroring that numbering is
 *    what makes the same transaction produce the same canonical list
 *    from every provider.
 *  - A creation frame maps to `to: null` with `createdContract` set
 *    only when the creation succeeded (Parity: `result.address`,
 *    absent on failure; callTracer: the frame's `to`, which is the
 *    created address, gated on success the same way). A
 *    selfdestruct frame maps to type `selfdestruct` with the
 *    beneficiary as `to`.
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
 * The BSC route also carries `timestamp` (from the block step); the
 * Parity route cannot — a Parity trace carries no block time — so
 * the optional field is absent there. That is the one field on
 * which the two routes' items differ.
 *
 * Paging is local: the whole list is fetched, sorted newest-first,
 * then sliced. The cursor is a namespaced offset
 * (`nodeflare-internal-by-transaction:<offset>`); a cursor from
 * another provider regroups to its issuer (`{ unservable }`) instead
 * of being misread as an offset here. The page-size guard mirrors
 * the explorer translation: more than 50 is invalid params, rejected
 * rather than clamped.
 *
 * A missing transaction raises the same canonical domain error the
 * explorer path produces for its HTTP 404 (code -32603, message
 * `Not found`) instead of an empty list — an empty list would claim
 * the transaction exists and moved nothing.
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

/**
 * One callTracer frame. `to` is absent on a creation frame whose
 * creation failed before an address was assigned... in practice the
 * tracer reports the would-be address; the schema allows absence so
 * the mapping can decide. `calls` is recursive.
 */
type CallFrame = {
  type: string
  from: string
  to?: string | undefined
  value?: string | undefined
  gas: string
  error?: string | undefined
  calls?: CallFrame[] | undefined
}

const callFrameSchema: z.ZodType<CallFrame> = z.lazy(() =>
  z.object({
    type: z.string().min(1),
    from: address,
    to: address.optional(),
    value: hexQuantity.optional(),
    gas: hexQuantity,
    error: z.string().min(1).optional(),
    calls: z.array(callFrameSchema).optional(),
  }),
)

/** The transaction header the BSC plan needs for block position. */
const transactionHeaderSchema = z.object({
  hash,
  blockNumber: hexQuantity.nullable(),
  transactionIndex: hexQuantity.nullable(),
})

/** The block header the BSC plan needs for the timestamp. */
const blockHeaderSchema = z.object({
  number: hexQuantity,
  timestamp: hexQuantity,
})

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
const CURSOR_NAMESPACE = "nodeflare-internal-by-transaction"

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
  timestamp?: string
}

type TransactionContext = {
  transactionHash: string
  blockNumber: string
  transactionIndex: number
  timestamp?: string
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

const mapCallFrame = (
  frame: CallFrame,
  context: TransactionContext,
  index: number,
): CanonicalInternalTransaction | undefined => {
  const type = frame.type.toLowerCase()
  const isCreate = type === "create" || type === "create2"
  const isSelfdestruct = type === "selfdestruct"
  if (!isCreate && !isSelfdestruct && CALL_TYPES.has(type)) {
    if (frame.to !== undefined && isPrecompileAddress(frame.to)) return undefined
  }

  // Frame success decides only whether a creation produced a
  // contract; the canonical success/error fields match the explorer
  // translation unconditionally (see the file header).
  const frameSucceeded = frame.error === undefined
  let to: string | null
  let createdContract: string | null = null
  if (isCreate) {
    to = null
    createdContract =
      frameSucceeded && frame.to !== undefined ? canonicalAddress(frame.to) : null
  } else {
    if (frame.to === undefined) {
      throw new Error("callTracer frame is missing its target address")
    }
    to = canonicalAddress(frame.to)
  }

  return {
    transactionHash: context.transactionHash,
    blockNumber: context.blockNumber,
    transactionIndex: context.transactionIndex,
    index,
    from: canonicalAddress(frame.from),
    to,
    createdContract,
    value: tokenAmountFromRaw(frame.value ?? "0x0"),
    gasLimit: canonicalHexQuantity(frame.gas),
    type,
    // Canonical success/error match the explorer translation
    // unconditionally; frame errors are not surfaced (file header).
    success: true,
    error: null,
    ...(context.timestamp === undefined ? {} : { timestamp: context.timestamp }),
  }
}

/**
 * callTracer tree → the full canonical list, newest-first, unpaged.
 * The walk is depth-first pre-order (a frame precedes its children,
 * children in call order); the root frame is the transaction itself
 * and is skipped, but its children are walked. Children of a dropped
 * precompile frame are walked too.
 */
const mapCallTracer = (
  root: CallFrame,
  context: TransactionContext,
): CanonicalInternalTransaction[] => {
  const items: CanonicalInternalTransaction[] = []
  const walk = (frame: CallFrame): void => {
    const mapped = mapCallFrame(frame, context, items.length + 1)
    if (mapped !== undefined) items.push(mapped)
    for (const child of frame.calls ?? []) walk(child)
  }
  for (const child of root.calls ?? []) walk(child)
  return sortCanonicalNewestFirst(items)
}

/** A block's hex-seconds timestamp as an ISO instant. */
const isoTimestamp = (hexSeconds: string): string =>
  new Date(Number(BigInt(hexSeconds)) * 1000).toISOString()

/* -------------------------------------------------------------------------- */
/* Translation                                                                 */
/* -------------------------------------------------------------------------- */

export const NODEFLARE_TRANSLATIONS: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getInternalTransactionsByTransaction",
    // The BSC plan's tracer call names the translation for coverage
    // and for function-step pricing; the Ethereum route's
    // `trace_transaction` is claimed explicitly in the defaults.
    upstream: "debug_traceTransaction",
    buildRpcPlan: (params, chain) => {
      const parsed = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (parsed === undefined) return undefined
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      if (cursorOffset(parsed.nextPage) === null) return { unservable: "nextPage" }
      const hash = parsed.transactionHash
      if (chain === "ethereum") {
        return { method: "trace_transaction", params: [hash] }
      }
      return [
        { method: "eth_getTransactionByHash", params: [hash] },
        (previous) => {
          const tx = previous[0]
          // A missing or still-pending transaction has no frames to
          // trace; end the plan and let the mapping raise the
          // canonical not-found error.
          if (tx === null || tx === undefined) return { done: true }
          const header = transactionHeaderSchema.parse(tx)
          if (header.blockNumber === null || header.transactionIndex === null) {
            return { done: true }
          }
          return {
            method: "debug_traceTransaction",
            params: [hash, { tracer: "callTracer" }],
          }
        },
        (previous) => {
          const header = transactionHeaderSchema.parse(previous[0])
          return {
            method: "eth_getBlockByNumber",
            params: [header.blockNumber!, false],
          }
        },
      ]
    },
    mapResponse: (result, params, chain) => {
      const parsed = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (parsed === undefined) throw new Error("missing canonical params")
      const offset = cursorOffset(parsed.nextPage)
      if (offset === null) throw new Error("foreign cursor reached mapResponse")

      // Plan results arrive as an array in step order.
      const results = result as unknown[]
      let all: CanonicalInternalTransaction[]
      if (chain === "ethereum") {
        const traces = results[0]
        // `null` (and an empty list, which no real transaction
        // produces: the root trace is always present) is a
        // transaction this upstream does not know.
        if (traces === null || traces === undefined) throw transactionNotFound()
        const parsedTraces = z.array(parityTraceSchema).parse(traces)
        if (parsedTraces.length === 0) throw transactionNotFound()
        all = mapParityTraces(parsedTraces)
      } else {
        // Fewer than three results means the plan ended early: the
        // transaction is missing or still pending.
        if (results.length < 3) throw transactionNotFound()
        const header = transactionHeaderSchema.parse(results[0])
        if (header.blockNumber === null || header.transactionIndex === null) {
          throw transactionNotFound()
        }
        const block = blockHeaderSchema.parse(results[2])
        const root = callFrameSchema.parse(results[1])
        all = mapCallTracer(root, {
          transactionHash: parsed.transactionHash.toLowerCase(),
          blockNumber: canonicalHexQuantity(header.blockNumber),
          transactionIndex: Number(BigInt(header.transactionIndex)),
          timestamp: isoTimestamp(block.timestamp),
        })
      }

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
