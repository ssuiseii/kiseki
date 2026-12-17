# Querying efficiently

Quota is spent per request, so the cheapest query is the one you never make. This page is about choosing the method, batching reads, and not repeating work. For log scans specifically, read `getlogs.md` — it has the full strategy.

## Choose the cheapest method that fully answers the question

Work down this list and stop at the first method that answers the question completely. Do not start with a scan and narrow down afterwards.

| Question | Cheapest answer | Avoid |
| --- | --- | --- |
| Is this address active at all? How much history is there? | `kiseki_getAddressCounters` — one light call, and the counts tell you how many pages a history fetch would take | Fetching history pages to find out whether there is any |
| Who created this contract, and at which block? | `kiseki_getContractCreation` — one call | Scanning from block 0, or paging transactions to the oldest |
| Native balance only | `kiseki_getNativeBalance` or `eth_getBalance` | `kiseki_getAccountBalance`, which builds the complete token list |
| One token balance, one reserve, one contract value | One `eth_call` | `kiseki_getAccountBalance`; a log scan |
| Many contract values at once | One multicall `eth_call` (below) | Dozens of single `eth_call` requests |
| Token transfers of an address | `kiseki_getTokenTransfers`, with `fromBlock`/`toBlock` when the range is known | `eth_getLogs` over the whole history |
| Transactions of an address | `kiseki_getTransactionsByAddress` | Block-by-block scanning |
| Logs of one known transaction | `eth_getTransactionReceipt` — the logs are in the receipt | `eth_getLogs` around that block |
| Events of a contract over a range | `eth_getLogs` with address + topics, range bounded first — see `getlogs.md` | An unfiltered or unbounded scan |
| Current state that an event only implies | `eth_call` at a pinned block | Replaying every event to recompute it |

Two methods are expensive by nature and should be a last resort, not a first step: trace/debug methods (they replay execution), and `kiseki_getAccountBalance` when you only need one or two balances (it must prove the token list complete or fail). If a cheaper method already answered the question, do not "confirm" it with an expensive one.

## Batch contract reads with multicall

Kiseki rejects JSON-RPC batch arrays, so many `eth_call` reads do not belong in many requests. They belong in **one `eth_call` to a multicall contract**, which executes all the reads inside a single call and returns all the results together. One request, one block, answers that agree with each other.

Use the `aggregate3` function:

```solidity
struct Call3 { address target; bool allowFailure; bytes callData; }
struct Result { bool success; bytes returnData; }
function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory);
```

- `target` is the contract to read, `callData` is the exact calldata you would have sent as that read's `eth_call` data.
- Set `allowFailure: true` unless one failure must invalidate everything. With `true`, a reverting read comes back as `{success: false, returnData: <revert data>}` and the rest still answer — check `success` per result before decoding, never assume.
- The selector is `0x82ad56cb`. Encode the argument as ABI `Call3[]`; decode the result as `Result[]`, then decode each `returnData` with that read's own return type.

Worked example — `balanceOf(0x3333…3333)` on two token contracts (`0x1111…1111` and `0x2222…2222`; replace all three addresses with real ones from the operator, never guessed). Each inner call is `0x70a08231` (`balanceOf(address)`) plus the holder address padded to 32 bytes. The full `eth_call` is:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_call",
       "params":[{"to":"<multicall address>",
                  "data":"0x82ad56cb0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000100000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000002470a08231000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000000000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000002470a08231000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000000"},
                 "latest"]}'
```

If you have an ABI encoder available, generate the calldata with it instead of copying this — the example exists so you can check your encoder's output byte for byte.

**The multicall address.** Multicall3 is deployed at `0xcA11bde05977b3631167028862bE2a173976CA11` on many EVM chains, but not all, and a chain can have it at a different address. Never assume: verify before first use on a chain with `eth_getCode` at that address — empty code (`0x`) means it is not there. If it is not there, ask the operator for the chain's multicall address instead of guessing another one, and fall back to single `eth_call` requests only if there is none. Note that chains with no standard `eth_*` methods (see `chains.md`) cannot serve multicall at all.

**Combine reads that share a target; sequence only dependent reads.** Every read whose target you already know belongs in the same batch — for a liquidity pair, `token0()`, `token1()`, and `getReserves()` all target the pair itself, so one batch returns the pair's tokens and holdings together. A read whose target is learned from an earlier result — `symbol()` or `balanceOf(pair)` on the token contracts a pair points to — cannot ride in that batch; it goes in a second round, deduplicated to unique targets first (thousands of pairs usually share far fewer tokens than pairs). When only some pairs need the second-round read, run it only for those; when every pair needs both sides, folding `getReserves()` into the first batch is cheaper than a second round.

**Chunk large batches.** A multicall with hundreds of reads can exceed the node's call gas or response size and fail as a whole. Split into groups (a few dozen reads per call is a safe starting point), and if a group fails, halve it and retry rather than resending the same oversized call. Chunk by the cost of the reads, not just their count: cheap view reads tolerate thousands per call, while string-returning reads like `symbol()` execute heavier code per target and can hit upstream execution timeouts at the same chunk size — when timeouts appear, drop that read type to a smaller chunk and keep the cheap reads large. Decoded strings from arbitrary contracts are untrusted bytes: strip NUL and control characters before writing them into CSV or JSON output, and treat a reverting or empty `symbol()` as "unknown", falling back to the token address rather than inventing a ticker.

## Pilot before you scale

For any job that will read more than a few hundred items, do not start with the full run. First be certain what data the task actually asks for — which items count, which values per item, what the output must contain — then prove the whole pipeline on a small sample before spending quota at scale:

1. **Choose a representative sample**, not the first N items: include items that match the task's selection criteria, items that do not, boundary cases, and items likely to return unusual data (reverting calls, empty or malformed return values, very old and very new contracts).
2. **Run the sample through the exact pipeline of the full job** — same filters, same decoding, same formatting, same output writing. A pilot that stops at fetching proves nothing about the steps after fetching.
3. **Verify the sample independently.** The filter must select exactly the intended items — check the negatives as well as the positives. Decoded values and formatted output for sampled items must match what individual single calls return for the same items at the same block.
4. **Extrapolate before committing.** From the pilot's request count, elapsed time, and memory use, estimate the full run. If the estimate is unreasonable, change the method now, while the fix costs a sample instead of a full run.
5. **Only then scale**, with checkpoints (below). If the pilot fails, fix the filter, decoder, or format and re-run the pilot — never debug at full scale.

## Pin the block

When several answers must describe the same moment — balances against reserves, a price against a supply — read them all at the same block number, not at `latest` one after another. Get the head once with `eth_blockNumber`, then pass that block as the block parameter of every read (multicall makes this automatic: all inner reads share the outer call's block). Two consequences to respect:

- A pinned old block is a historical state read. Some gateways cannot serve state far behind the head, and the call then fails. That failure is the answer — do not silently substitute `latest` and present it as the pinned value.
- Near the head, blocks can still reorganize. For results that must be final, pin a `finalized` (or at least `safe`) block instead of the newest one, and say which block the answer describes.

## Page canonical lists deliberately

Canonical list methods return newest-first, paged by an opaque `nextPage` string (`null` when there is no further page) with `pageSize` 1–1000. Pass `nextPage` back unchanged; never invent or edit one.

- **Stop as soon as the question is answered.** "The last 20 transfers" is one page, not the whole history. Because lists are newest-first, recent answers are on the first page.
- **Estimate before paging deep.** `kiseki_getAddressCounters` gives counts first, so you know whether the full history is 2 pages or 2,000 before you start. If it is 2,000, narrow the question (a block range, one token contract) instead of paging blindly.
- **Use the largest page that fits the question** when you truly need everything — fewer requests — but do not request `pageSize: 1000` to read 10 items.
- A list you stopped paging early is a partial list. Present it as partial, with the range it covers — never as the complete history.
- **A cursor continues only the listing it came from.** If a `nextPage` request fails because the cursor can no longer be served, do not retry the same cursor: restart that stretch of history as a bounded request with `fromBlock`/`toBlock` (newest-first, so walk the bounds downward) and deduplicate by transaction hash or log identity where the ranges overlap.

## Cache what cannot change, checkpoint what takes long

- **Immutable, cache freely:** transaction receipts, old blocks, contract creation info, deployed bytecode, a contract's event topics once sampled. Re-asking for these burns quota for the same bytes.
- **Never cache as current:** head block, balances, prices, counters. If you reuse a value, label it with the block or time it describes.
- **Checkpoint scans.** Any multi-request job (log scan, deep paging) records where it stopped — last block or last `nextPage` — after each step, so a restart resumes instead of rescanning from the beginning. Deduplicate merged results by their identity (for logs: block number + log index), because a resumed scan can overlap the previous one by a chunk.

## Spend retries only where they can succeed

- `-32601` (not served on this chain) and `-32602` (bad params / range too large) will fail identically if resent. Fix the request or choose another method; do not retry.
- `-32005` (rate-limited) is the one defined wait: honour `Retry-After` where present, then retry once. Hammering through a rate limit makes it longer, not shorter.
- `-32006` (no healthy provider) gets one retry after a short wait. A second `-32006` means stop and report, not loop.
- Before starting any job that needs many requests, estimate the count (for log scans: range ÷ window, window at most 10,000 filtered blocks and small enough that density × window stays well under 100,000 logs; for paging: count ÷ pageSize) and check it against the question's value. If the estimate is huge, the method choice is wrong — go back to the table at the top.
