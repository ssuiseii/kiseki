# `eth_getLogs`

`eth_getLogs` is the one standard method Kiseki does not simply
proxy: providers cap log queries in incompatible ways, so Kiseki
splits a request into chunks, spreads them across the providers
that are ready, and merges the results into a single standard
response. A client sees a normal JSON-RPC result — never a
Kiseki-specific error telling it to retry smaller.

## Limits

| Limit | Value |
| --- | --- |
| Max range per request | 100 blocks |
| Chunk size | 10 blocks |
| Max upstream calls per request | 100 |
| Max logs in the merged result | 100,000 |
| Parallel chunks in flight | 4 |
| Bounded wait when no provider is ready | 30 seconds per chunk |
| `Retry-After` on rate-limit | 500 ms – 30 s |

A request over the ceiling fails pre-flight with `-32602` and no
upstream call is made. `data.reason` names the limit:
`range_too_large`, `call_budget_exceeded`, or
`log_ceiling_exceeded` — see [errors.md](errors.md). Split the
range into smaller requests and retry.

## How a request is served

1. **Resolve the range.** `earliest` defaults the start of the
   range; `latest` is resolved with one `eth_blockNumber` call, so
   the range is fixed before any log is fetched. `fromBlock` after
   `toBlock` is `-32602`.
2. **Plan chunks.** The range is cut into 10-block chunks. Each
   provider declares its own limits (max block range, max results,
   archive support, how to recognise a limit error); the planner
   reads those declarations, so a chunk never exceeds what its
   provider allows. A provider with no declared limits is treated
   conservatively (10-block chunks).
3. **Run chunks in parallel** (4 at a time), one provider per
   chunk — never the same chunk to all providers.
4. **Merge.** Logs are sorted by `(blockNumber, logIndex)` and
   deduped into one array, returned as a normal `eth_getLogs`
   result. A partial log array is never returned silently: either
   the whole range is answered, or the item fails.

## What happens when a chunk fails

| Failure | Behaviour |
| --- | --- |
| Limit error (range or result cap) | The chunk is split in half and retried. |
| Rate-limited or sick provider | The chunk fails over to the next ready provider. |
| Misconfigured provider (bad credentials, bad config) | The provider is dropped for this request. |
| Domain error (e.g. the filter itself is invalid) | The whole request fails; the error passes through. |
| No provider ready | Bounded wait: Kiseki waits until the earliest provider recovers, at most 30 seconds per chunk. If none recovers in time, if no candidate exists at all, or if the call budget is exhausted, the request fails fast with `-32005` and HTTP 429 + `Retry-After`. |

## Tags and archive reads

- `safe`, `finalized`, and `pending` as `fromBlock`/`toBlock`
  are **not** chunked: they fall back to the single-attempt path
  (one upstream call, no splitting, no merging).
- A range spanning more than 128 blocks is treated as an archive
  read and is only routed to archive-capable providers.

## Example

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs",
       "params":[{"fromBlock":"0x0","toBlock":"0x63",
                  "address":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}]}'
```

`0x0`–`0x63` is exactly 100 blocks, so this request is served as
10 chunks of 10 blocks. A range of 101 blocks is rejected with
`-32602`, `data.reason: "range_too_large"`.
