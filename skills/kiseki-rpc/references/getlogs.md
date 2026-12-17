# `eth_getLogs`, economically

`eth_getLogs` returns event logs for a block range. It is the right tool for "every occurrence of this event in this range" — and the most expensive tool for almost everything else. The economical way to use it is: **bound the range first, learn the exact filter from a real transaction, then scan narrowly.** Never scan blindly from block 0 to `latest`.

Before scanning at all, check whether a cheaper method already answers the question (see `querying.md`): token transfers of an address are `kiseki_getTokenTransfers`, the logs of one known transaction are in its `eth_getTransactionReceipt`, and current state is an `eth_call`. A log scan is for events no canonical method lists.

## Limits

The range ceiling depends on whether the request is filtered. A request counts as filtered when it carries an `address` or a non-empty `topics` array.

| Limit | Filtered (address or topics) | Unfiltered |
| --- | --- | --- |
| Max range per request | 10,000 blocks | Per chain, see below |
| Max logs in the result | 100,000 | 100,000 |
| Max upstream calls Kiseki spends on one request | 100 | 100 |

Unfiltered maxima per chain: `ethereum` 50, `polygon` 60, `base` 450, `arbitrum` 1,200, `bsc` 100, `optimism` 40, `zksync` 100; any other chain 100. An unfiltered scan is almost always the wrong method — add a filter or use a canonical method instead.

Within these ceilings, Kiseki splits a wide filtered request into internal chunks across its providers and answers with one normal JSON-RPC result — you do not chunk by hand, and you never get an error telling you to retry smaller for a request Kiseki can serve. Chunk sizes adapt to the density Kiseki measures for your filter: a sparse or empty range widens, so a 10,000-block window with few or no matching logs is served in a handful of calls, while a dense range narrows. A request beyond a ceiling fails with `-32602`; `data.reason` names the limit: `range_too_large` (range over the ceiling above), `log_ceiling_exceeded` (the estimated or merged result would pass 100,000 logs), or `call_budget_exceeded` (the planned chunks would exceed the call budget — for a dense filter this binds long before the range ceiling). The error's `data` carries the actual `maxBlocks`, `maxLogs`, `maxCalls`, and for the call budget also `callsNeeded` and `plannedCallsTarget`, so read them instead of assuming. `fromBlock` after `toBlock` also fails with `-32602`. Plan a scan as a sequence of filtered requests of up to 10,000 blocks, sized so each one's expected log count stays well under 100,000.

## The strategy: bound, sample, then scan

### 1. Bound the range with `kiseki_getContractCreation`

A contract cannot emit logs before it exists, so the creation block is the earliest `fromBlock` you ever need. One call gets it:

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getContractCreation",
 "params":[{"address":"0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f"}]}
```

The result carries `creator`, `creationTransactionHash`, `blockNumber`, and `timestamp`. Record `blockNumber` as the scan's lower bound. This one request replaces what would otherwise be the most wasteful part of a blind scan: every block before deployment, guaranteed empty.

If all four creation fields are `null`, there is no creation record for the address — it may be an externally owned account, an unused address, or a genesis/predeployed contract. Do not fall back to block 0. Instead, bound the range by the question itself (a date, a known transaction, the last N blocks), or find the first activity through `kiseki_getTransactionsByAddress` — and state the bound you used, because results are only complete within it.

Also bound the top: scan to a specific block (the head you read once with `eth_blockNumber`, or `finalized` if the result must not reorganize), not to a moving `latest` you re-read per chunk.

### 2. Sample a transaction to learn the topics

Do not guess the event signature or topic layout from a name or an ABI you have not verified. Learn it from a real log:

1. Take a sample transaction involving the contract: the creation transaction from step 1, or a recent one from `kiseki_getTransactionsByAddress` with a small `pageSize`. Pick one likely to emit the event you want.
2. Fetch its receipt with `eth_getTransactionReceipt` and look at the logs whose `address` is the contract.
3. Read the `topics` array of the matching log. `topics[0]` is the event signature hash; `topics[1]`, `topics[2]`, `topics[3]` are the indexed arguments in order. That tells you exactly which positions you can filter on.

If the sample has no log from the contract, or several different events, sample another transaction or two before scanning. Two or three receipt calls are far cheaper than a scan with the wrong filter returning nothing — or everything.

### 3. Scan with address + topics, in chunks

Build the narrowest filter the question allows:

- `address`: the contract. An address array matches any of them; one address is narrower than many.
- `topics[0]`: the event signature hash from the sample. This alone usually cuts the result by orders of magnitude.
- Indexed positions: filter further where the question names a party. An address in a topic is left-padded to 32 bytes: `0x000000000000000000000000` followed by the 40 hex digits of the address. Use `null` for a position you do not filter, and an array at one position to match any of several values (OR within the position, AND across positions).

Example — ERC-20 `Transfer` events (`topics[0]` is `0xddf252ad…b3ef`, the hash of `Transfer(address,address,uint256)`) sent **by** one address, over 100 blocks:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs",
       "params":[{"fromBlock":"0x13a9c10","toBlock":"0x13a9c73",
                  "address":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
                  "topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                            "0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045"]}]}'
```

`0x13a9c10`–`0x13a9c73` is 100 blocks, well inside the 10,000-block filtered ceiling, so the request is served as one call. Verify the topic hash against your sample log before scanning — the sample is the source of truth, this example only shows the shape.

Then walk the range in windows and checkpoint as you go. Kiseki chunks internally, so your window can be up to 10,000 blocks; size it by expected density, not by habit:

```text
start = creationBlock
window = min(10000, blocks that should yield well under 100000 logs at the probed density)
while start <= targetBlock:
    end = min(start + window - 1, targetBlock)
    logs = eth_getLogs(fromBlock=start, toBlock=end, address, topics)
    append logs; record checkpoint = end   # resume from end + 1
    start = end + 1
```

If a window answers `-32602` with `log_ceiling_exceeded` or `call_budget_exceeded`, halve that window (and tighten topics if you can) and retry the smaller pieces — the same window unchanged fails identically. Convert block numbers to hex quantities for the request (`0x` + minimal hex). An empty window is a normal result, not an error. Merge window results in block order and deduplicate by block number + log index if a resumed scan overlaps.

## Estimate before you scan

Two numbers decide whether a scan is sane, and both are computable before the first request:

- **Requests:** `ceil((targetBlock - creationBlock + 1) / window)`, with `window` at most 10,000. A contract created 1,000,000 blocks ago still means at least 100 requests even with a perfect filter — at that point the scan is the wrong method for most questions. Narrow instead: a shorter time window, a more specific topic filter, or a canonical method (`kiseki_getTokenTransfers` with `fromBlock`/`toBlock` answers transfer questions without scanning). If the full scan is genuinely required, say the estimate up front and checkpoint so the work is never repeated.
- **Logs:** `density × range` must stay under 100,000 per request. Density is what actually binds for busy contracts: a filter matching 50 logs per block fills the 100,000-log ceiling in 2,000 blocks, long before the 10,000-block range ceiling. Probe density first with one modest window (a few hundred blocks) in a busy period; if it returns a flood, tighten the topics or shrink the window before committing to the whole range. Kiseki also estimates this itself and rejects an over-ceiling request pre-flight, so a probe is how you avoid burning attempts on rejections.

## Completeness and failure

- A scan is complete only when every window in the range succeeded. If a window fails and cannot be retried successfully, the merged result is partial — present it as partial, naming the blocks covered and the gap. Never present a partial scan as the full history.
- `-32602` with `range_too_large` / `call_budget_exceeded` / `log_ceiling_exceeded`: the window is too wide or too dense. Split it smaller (for density, also tighten topics) and retry the smaller pieces. Resending the same window unchanged fails identically.
- `-32005` with HTTP 429 + `Retry-After`: rate-limited. Wait the `Retry-After` seconds, then retry the same window. Do not skip it and continue — that silently holes the range.
- Logs near the head can disappear in a reorganization. For results that must be final, end the scan at `finalized` or re-check the last chunks after finalization.
