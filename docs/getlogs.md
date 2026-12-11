# `eth_getLogs`

`eth_getLogs` is the one standard method Kiseki does not simply
proxy: providers cap log queries in incompatible ways, so Kiseki
splits a request into chunks, spreads them across the providers
that are ready, and merges the results into a single standard
response. A client sees a normal JSON-RPC result — never a
Kiseki-specific error telling it to retry smaller.

## Limits

There is no single block ceiling. The range a request may span
depends on whether the filter narrows it, and the log ceiling
binds before the range ceiling does:

| Limit | Value |
| --- | --- |
| Max range, filtered (address or topics) | 10,000 blocks |
| Max range, unfiltered, per chain | ethereum 50, polygon 60, base 450, arbitrum 1200, bsc 100, optimism 40, zkSync 100, other chains 100 (interim) |
| Chunk size | Adaptive — see below, never over 1,000 blocks |
| Max upstream calls per request | 100 hard, 80 planned (the rest is reserve for splits, retries, and failover) |
| Max logs in the merged result | 100,000 |
| Parallel chunks in flight | 4 |
| Bounded wait when no provider is ready | 30 seconds per chunk |
| `Retry-After` on rate-limit | 500 ms – 30 s |

A request over a ceiling fails pre-flight with `-32602` and
`data.reason` naming the limit: `range_too_large`,
`call_budget_exceeded`, or `log_ceiling_exceeded` — see
[errors.md](errors.md). With a known filter density the rejection
happens before any upstream call; with an unknown (cold) filter it
costs one probe call. Split the range into smaller requests and
retry.

## How a request is served

1. **Resolve the range.** `earliest` defaults the start of the
   range; `latest` is resolved with one `eth_blockNumber` call, so
   the range is fixed before any log is fetched. A `toBlock` past
   the known head is clamped to the head before any planning.
   `fromBlock` after `toBlock` is `-32602`.
2. **Pre-flight log estimate.** The expected log count is the range
   times the filter's density, learned from previous requests. When
   the estimate is over 100,000 the request is rejected with
   `-32602`, `data.reason: "log_ceiling_exceeded"`, before any
   upstream call. A cold filter — no density history — first sends
   one probe chunk (at most 100 blocks) to the widest ready
   provider and estimates from what it returns; a cold rejection
   costs that one call.
3. **Plan chunks adaptively.** There is no fixed chunk size. Each
   provider declares its own limits (max block range, max results,
   archive depth, how to recognise a limit error) and the planner
   reads those declarations: a declared max block range caps the
   chunk directly; otherwise a declared max results caps it through
   the density estimate at 70% of the cap; with no density known at
   all the start is conservative at 10 blocks. No chunk is ever
   larger than 1,000 blocks, whatever a provider declares. A
   provider with no declared limits is treated conservatively
   (10-block chunks). A provider whose max block range is under 5%
   of the total range is left out of the initial scheduling but
   stays as a fallback.
4. **Run chunks in parallel** (4 at a time), one provider per
   chunk — never the same chunk to all providers. Candidates are
   ordered by latency learned from previous requests (normalised
   per log per block) combined with remaining credit; a slow
   provider is cooled down with exponential backoff (1–2–5–10
   minutes) and re-enters through one small probe chunk.
5. **Early abort.** After each finished chunk the total is
   projected from the running density: if finished logs plus
   remaining blocks times that density would pass 100,000, no new
   chunks are claimed and the request fails with `-32602`,
   `log_ceiling_exceeded`.
6. **Merge.** Logs are sorted by `(blockNumber, logIndex)` and
   deduped into one array, returned as a normal `eth_getLogs`
   result. A partial log array is never returned silently: either
   the whole range is answered, or the item fails. The merger
   fail-hard check stays as the final guard — the pre-flight is an
   estimate, the merger is the truth.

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
- Archive eligibility is per provider, not per range: a provider
  serves a historical range only when its declared log depth
  (`logsDepth`) reaches back from the chain head to the range
  start. A wide range is not by itself an archive read, and a
  narrow range is not by itself a recent one.

## Example

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs",
       "params":[{"fromBlock":"0x0","toBlock":"0x63",
                  "address":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}]}'
```

`0x0`–`0x63` is a filtered range of 100 blocks, inside the 10,000
filtered ceiling. It is served in adaptive chunks sized from the
chosen provider's declared limits and the filter's learned density
(a cold filter first sends one probe chunk of at most 100 blocks).
A filtered range over 10,000 blocks is rejected with `-32602`,
`data.reason: "range_too_large"`; an unfiltered range over its
chain's ceiling is rejected the same way.
