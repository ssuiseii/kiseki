# Errors

Kiseki answers errors as JSON-RPC 2.0 error objects:

```json
{"jsonrpc":"2.0","id":1,
 "error":{"code":-32601,"message":"kiseki_getInternalTransactionsByAddress is not supported on bsc",
          "data":{"chain":"bsc","method":"kiseki_getInternalTransactionsByAddress","cap":"method"}}}
```

`id` is the request's id, or `null` when the request itself could not be read. Everything below is an error Kiseki itself emits. For standard methods, an upstream provider's own error passes through verbatim instead — any provider error code can appear there, and Kiseki does not rewrite it. Kiseki itself emits `-32601` when no configured provider serves the method on the chain (see the table). A `-32601` can also pass through verbatim from an upstream provider for a standard method — read its message before deciding what it means.

HTTP status is 200 for JSON-RPC errors, with one exception: a rate-limited `eth_getLogs` request (`-32005`) answers HTTP 429 with a `Retry-After` header in seconds. A `-32005` from any other method arrives with HTTP 200 and no `Retry-After` header.

## Error table

| Code | Message | When | What to do |
| --- | --- | --- | --- |
| `-32000` | `unauthorized` | The key in the URL path does not match any configured client key (`data: {reason: "bad credentials"}`). | Check the key. The key is the token value, not its label. |
| `-32600` | `invalid request` | The body is not JSON, not an object, has no `method` string, the URL has no chain segment, or the body is a JSON array (batch). Kiseki accepts one JSON-RPC object per request only — send batch items one at a time. | Fix the request shape. |
| `-32601` | `<method> is not supported on <chain>` | No provider configured for this chain serves the method. Checked before any upstream call and before any quota is charged. `data: {chain, method, cap}`. | Use a method the chain's providers serve (see `chains.md`), or configure a provider that serves it. Do not retry. |
| `-32006` | `no healthy provider for <method> on <chain> right now` | Providers that cover this method exist, but none is healthy right now (all sick, unsupported, or down). The method itself is served on this chain. Two deterministic variants share the code: `<method> with the <param> param is not supported on <chain>` (`data.cap: "params"`, `data.unsupportedParams` lists the offending field(s) — no provider can serve that param, retrying cannot help; change or drop that field) and an archive-depth message (`data.cap: "archive"` — no provider reaches that far back). | For the transient message, retry once after a short wait. For the params and archive variants, change the request instead. |
| `-32602` | `invalid params` | The params are malformed. For canonical methods: a missing required field, an unknown field, a bad address/hash/quantity, or a `pageSize` outside 1–1000. For `eth_getLogs`: a non-object filter, a bad `fromBlock`/`toBlock`, `fromBlock` after `toBlock`, or a range over the ceiling (see below). `data` names the offending field or reason, never a value. | Fix the params. |
| `-32603` | `internal error` | Kiseki could not produce an answer. Three cases: `canonical response mapping failed` (the upstream answer could not be mapped into the canonical shape — retrying cannot fix it); `token price not available` (`data: {reason: "price_not_available", contract, chain}`); `params cannot be served by this provider` (the params are valid but no provider can represent them). | For a missing price, nothing to retry — the token has no price on that chain. For a mapping failure, report it; it is not a client error. |
| `-32005` | `all providers for <method> on <chain> are rate-limited` | Every provider that could serve the request is rate-limited or cooling down. For `eth_getLogs` the gateway answers HTTP 429 with a `Retry-After` header; for other methods the error arrives with HTTP 200 and no header. | For `eth_getLogs`, wait the `Retry-After` seconds, then retry. For other methods, wait a few seconds, then retry once. Do not retry immediately. |
| `-32007` | `broadcast state unknown` | `eth_sendRawTransaction` finished in an unknown state — Kiseki cannot tell whether the transaction was broadcast. | Check the chain (by nonce or hash) before resending; resending blindly can double-spend. |
| `-32008` | `providers for <method> on <chain> are misconfigured` | Every remaining candidate is misconfigured (bad credentials, bad config). | Ask whoever runs the gateway to fix the configuration. |

## `eth_getLogs` ceiling errors

A log request over the ceiling fails with `-32602`:

| `data.reason` | Meaning | `data` also carries |
| --- | --- | --- |
| `range_too_large` | The range spans more blocks than the ceiling for its filter kind: 10,000 blocks when filtered (address or topics), far less unfiltered (per chain). | `rangeBlocks`, `maxBlocks`, `maxLogs`, `maxCalls` |
| `call_budget_exceeded` | The planned chunks for the range would exceed the call budget. Chunk sizes follow the measured density of the filter, so this binds on dense ranges; sparse or empty ranges widen and serve. | `callsNeeded`, `plannedCallsTarget`, `maxCalls`, `maxBlocks`, `maxLogs` |
| `log_ceiling_exceeded` | The estimated or merged result would exceed 100,000 logs. | `total`, `maxLogs`, `maxBlocks`, `maxCalls` |

Split the range into smaller requests and retry the smaller pieces; for density, also tighten the topics. Read `maxBlocks` from the error's `data` rather than assuming a ceiling — see `getlogs.md` for the filtered and unfiltered limits.

## Retrying

- `-32005`: for `eth_getLogs`, retry after `Retry-After`; for other methods, wait a few seconds, then retry once.
- `-32601`: do not retry. The method is not served on this gateway — use a method the chain serves (see `chains.md`), or configure a provider that serves it.
- `-32006`: for the transient `no healthy provider … right now` message, retry once after a short wait; a second one means the covering providers are still down. The `with the <param> param is not supported` and archive-depth variants are deterministic — change the request, do not retry it unchanged.
- `-32602`, `-32603`: fix the request first; retrying is pointless.
- `-32008`: retry after the configuration is fixed.
- `-32007`: never blindly retry a broadcast. Verify on-chain first.
