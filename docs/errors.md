# Errors

Kiseki answers errors as JSON-RPC 2.0 error objects:

```json
{"jsonrpc":"2.0","id":1,
 "error":{"code":-32601,"message":"method not supported by any configured upstream",
          "data":{"chain":"ethereum","method":"kiseki_getTokenPrice","cap":"..."}}}
```

`id` is the request's id, or `null` when the request itself could
not be read. Everything below is an error Kiseki itself emits. For
standard methods, an upstream provider's own error passes through
verbatim instead — any provider error code can appear there, and
Kiseki does not rewrite it.

HTTP status is 200 for JSON-RPC errors, with one exception:
`-32005` (rate-limited) answers HTTP 429 with a `Retry-After`
header in seconds.

## Error table

| Code | Message | When | What to do |
| --- | --- | --- | --- |
| `-32000` | `unauthorized` | The key in the URL path does not match any configured client key (`data: {reason: "bad credentials"}`). | Check the key. The key is the token value from the config, not its label. |
| `-32600` | `invalid request` | The body is not JSON, not an object, has no `method` string, or the URL has no chain segment. | Fix the request shape. |
| `-32601` | `method not supported by any configured upstream` | No provider configured for this chain serves the method. Checked before any upstream call and before any quota is charged. `data: {chain, method, cap}`. | Use a method the chain's providers serve (see [chains.md](chains.md)), or configure a provider that serves it. |
| `-32602` | `invalid params` | The params are malformed. For canonical methods: a missing required field, an unknown field, a bad address/hash/quantity, or a `pageSize` outside 1–1000. For `eth_getLogs`: a non-object filter, a bad `fromBlock`/`toBlock`, `fromBlock` after `toBlock`, or a range over the ceiling (see below). `data` names the offending field or reason, never a value. | Fix the params. |
| `-32603` | `internal error` | Kiseki could not produce an answer. Three cases: `canonical response mapping failed` (the provider answered but the mapping into the canonical shape failed — a provider bug, retrying another provider cannot fix it); `token price not available` (`data: {reason: "price_not_available", contract, chain}`); `params not servable by upstream` (the params are valid but no provider can represent them). | For a missing price, nothing to retry — the token has no price at that provider. For a mapping failure, report it; it is not a client error. |
| `-32005` | `all providers rate-limited` | Every provider that could serve the request is rate-limited or cooling down, including after the bounded wait for `eth_getLogs`. HTTP 429 with `Retry-After`. | Wait the `Retry-After` seconds, then retry. Do not retry immediately. |
| `-32006` | `no healthy provider` | No provider is healthy for this chain and method (all sick, unsupported, or down). | Retry later; check the gateway's provider health. |
| `-32007` | `broadcast state unknown` | `eth_sendRawTransaction` finished in an unknown state — Kiseki cannot tell whether the transaction was broadcast. | Check the chain (by nonce or hash) before resending; resending blindly can double-spend. |
| `-32008` | `provider is misconfigured` | Every remaining candidate is misconfigured (bad credentials, bad config). | Fix the provider configuration; the gateway log names the provider. |

## `eth_getLogs` ceiling errors

A log request over the ceiling fails pre-flight with `-32602` and
no upstream call is made:

| `data.reason` | Meaning | `data` also carries |
| --- | --- | --- |
| `range_too_large` | The range spans more than 100 blocks. | `rangeBlocks`, `maxBlocks`, `maxLogs`, `maxCalls` |
| `call_budget_exceeded` | The range would need more than 100 upstream calls. | `callsNeeded`, `maxCalls`, `maxBlocks`, `maxLogs` |
| `log_ceiling_exceeded` | The merged result would exceed 100,000 logs. | `total`, `maxLogs`, `maxBlocks`, `maxCalls` |

Split the range into smaller requests and retry. The ceiling is
100 blocks per request — see [getlogs.md](getlogs.md).

## Retrying

- `-32005`: retry after `Retry-After`. Anything else in this table
  is final for that request: retrying the same request will fail
  the same way.
- `-32601`, `-32602`, `-32603`: fix the request or the
  configuration first; retrying is pointless.
- `-32006`, `-32008`: retry after the provider recovers or the
  configuration is fixed.
- `-32007`: never blindly retry a broadcast. Verify on-chain
  first.
