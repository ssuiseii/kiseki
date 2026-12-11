# Measuring a new upstream provider

Before writing a provider package, measure the values below and fill them into `defaults.ts` and `limits.ts`. A guessed number is worse than an unknown one: declare unmeasured values as `null` and the planner will start conservatively instead of sending requests the upstream rejects. Keys come from the operator for the measurement session only — never write a key to disk, to a document, or to a commit.

## What to measure

| Data | How to get it | Where it goes |
| --- | --- | --- |
| Unfiltered `eth_getLogs` density (logs/block, per chain) | `eth_getLogs` with no address and no topics, over windows of 10, 50, and 100 blocks anchored at head, each window twice. Record P50 and P90 of logs per block, plus the window and the head block. | Chunk sizing and the pre-flight log estimate |
| Filtered `eth_getLogs` density (logs/block, per filter) | Same, per filter (chain, lowercase address, first topic, topic count), over windows of 100, 1,000, and 5,000 blocks, each twice. Never substitute one filter's density for another's. | Chunk sizing and the pre-flight log estimate |
| Maximum block range per call | Ladder with a low-density filter (so the result cap does not bind first): 10, 100, 1,000, 10,000, 100,000 blocks, then binary-search the boundary and repeat it twice. Record the exact error code and message verbatim, and whether the limit is the inclusive window or `toBlock - fromBlock`. | `maxBlockRange` in `limits.ts` |
| Maximum results per call | Unfiltered query, growing the window until the provider refuses. Record the exact error code and message verbatim. | `maxResults` in `limits.ts` |
| `toBlock` past head | Two calls with the same `fromBlock`: one with `toBlock` equal to head, one with `toBlock` equal to head plus 5. Identical log counts mean the provider clamps to head; a failure means it rejects and the engine must clamp first. | Whether the engine clamps `toBlock` before sending |
| Batch limit | Same cheap call (for example `eth_blockNumber`) in one request body, with item counts of 2, 3, 4, 5, 10, 20, 50, 100, 120, 121. Record the largest count that succeeds and the error for the first failing count. | Whether the pool may batch calls to this provider |
| Rate limit | Sequential calls at increasing rates, then parallel bursts of 5 and 30 concurrent calls. Record the HTTP status, error code and message, and whether a retry delay is given. | Bucket capacity and refill rate in `defaults.ts` |
| Archive depth, logs | `eth_getLogs` over 10 blocks at head minus 1,000, 10,000, 50,000, and 100,000, plus blocks 0–9. Record the exact error verbatim at the failing depth. | `logsDepth` in `limits.ts` (infinity, a block count, or `null`) |
| Archive depth, state | `eth_getBalance`, `eth_getCode`, and `eth_call` at head minus 128, 1,000, 10,000, 20,000, 50,000, and 100,000, plus block 1. Use an account whose balance changes block to block. Measure separately from logs — a provider can serve one and not the other. | `stateDepth` in `limits.ts` (infinity, a block count, or `null`) |
| Method support, per chain | One matrix, every method on every chain with valid parameters. Check standard methods, `eth_coinbase` / `eth_mining` / `eth_getUncleCountByNumber`, `trace_transaction` / `trace_block` / `trace_filter` / `trace_call`, `debug_traceTransaction` and `debug_traceBlockByNumber` with and without a tracer, `txpool_content` / `txpool_status`, and the full filter lifecycle (`eth_newFilter`, `eth_getFilterChanges`, `eth_getFilterLogs`, `eth_uninstallFilter`). Record live or refused with the exact error verbatim. Never claim a method that was not measured. | `methods` and `excludedMethods` in the provider defaults |
| Latency | P50 and P90 per chunk size (10, 50, 100, 200 blocks), normalised as milliseconds per log (or per block when a call returns no logs). Measure sequential calls first, then parallel bursts of 5 and 30. | Provider preference and latency scoring |

## Recording results

Write one research note per provider under `notes/research-notes/`, named after the provider. For every measurement record the chain, the head block, the exact block numbers, the timestamp, the provider tier, and the exact error code and message verbatim for every refusal. Never record the key itself. Label every number:

| Label | Meaning |
| --- | --- |
| Measured | Repeated, consistent, exact number |
| Observed | Clearly seen, but not repeated enough to be an exact number |
| Inconsistent | Repeated with contradicting results — do not use for decisions |

## From measurements to code

| Measured value | Code field |
| --- | --- |
| Maximum block range, maximum results, logs depth, state depth | `limits.ts`, one profile per method |
| Method patterns and their exclusions, archive depths, bucket capacity and refill | `defaults.ts`, per chain |
| A range limit that sometimes passes and sometimes fails at the same value | `maxBlockRange: null` with the unknown-range flag set |
| An error code shared by several different failures | Match on the error message as well as the code, and return no match for errors the matcher does not recognise |

When a value is unmeasured, leave it `null` and list it as a gap in the research note. Update the research note first, then the provider's `defaults.ts` and `limits.ts`.
