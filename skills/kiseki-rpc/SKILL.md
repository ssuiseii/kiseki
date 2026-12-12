--- name: kiseki-rpc description: Send JSON-RPC requests to a running Kiseki proxy — standard eth_* methods, trace_*/debug_* on some chains, and the thirteen canonical kiseki_* methods — with copy-paste examples and per-chain coverage. Use this skill whenever you need onchain data through Kiseki, before making a Kiseki request, fetching eth_getLogs, or using any method whose name starts with kiseki_. Never guess the request format, parameter shapes, or which chains a method supports: this skill is the only source of truth — there is no other documentation available to you. Send one request at a time; batch arrays are rejected.
---

# Use a running Kiseki proxy

Kiseki is a self-hosted EVM JSON-RPC gateway. It gives you one endpoint for many EVM chains: standard `eth_*` methods work as usual, and thirteen canonical `kiseki_*` methods return explorer data in one identical shape no matter which chain you query.

This skill is request-only. It teaches you how to call a Kiseki gateway that is already running. It does not cover running, installing, or configuring a gateway. **Everything you need is in this skill and its references.** There is no other documentation to consult — do not look for the gateway's code or configuration; you do not have it.

Coverage in this skill assumes the gateway's standard provider set. A method listed here can still be unserved on a particular gateway if the provider behind it is not configured there — the gateway then answers `-32601` (see rule 5), not a wrong-chain answer.

## Before your first call

You need two things, both from the person who runs the gateway:

- The gateway URL. When the gateway runs locally it is `http://127.0.0.1:8181` by default.
- A client key. It goes in the URL path, after the chain name.

If you do not have a URL or a key, ask the user for them. Never invent a URL, a key, or a chain name.

Check the gateway is up (no key needed):

```sh
curl http://127.0.0.1:8181/healthz
# {"ok":true}
```

## The rules — read these before any call

1. **One request per call. Never a batch array.** The body must be a single JSON-RPC object. A JSON array (even with one item) is rejected with `-32600` (`invalid request`). To make several calls, send them one at a time.
2. **Auth is the URL path only.** `POST /{chain}/{key}`. There is no `Authorization` header and no `?apikey=` query parameter — both are ignored or rejected. A wrong key answers `-32000` (`unauthorized`).
3. **Use Kiseki chain names**: `ethereum`, `base`, `bsc`, `polygon`, `arbitrum`, `optimism`, `zksync`, and others — see `references/chains.md`. Short aliases (`eth`, `bnb`, `matic`, `arb`) are rejected.
4. **Canonical params are strict.** Every `kiseki_*` method takes `params` as an array with exactly one object (`params: [{address: "0x…"}]`). An unknown field fails the whole call with `-32602` — never silently dropped. Copy the example params in `references/methods.md` exactly and only add fields the method lists.
5. **Check `references/chains.md` before a first call on a chain.** A method that works on one chain can answer `-32601` (method not supported) on another: no provider on this gateway serves the method on that chain — do not retry it, pick a method the chain serves. `-32006` (no healthy provider) is different: providers that cover the method exist but none is healthy right now — retry once after a short wait. Kiseki itself emits `-32601` for an unserved method; a `-32601` can also pass through verbatim from an upstream provider for a standard method, so read its message before deciding what it means.
6. **Results are normalized.** Addresses are lowercase. Hex quantities are minimal (`0x` + no leading zeros, `0x0` for zero). Amounts are `{value, valueRaw}` strings — never JSON numbers. Lists ordered by block are newest-first. Canonical transactions carry no `nonce` — use standard `eth_getTransactionByHash` when you need one.
7. **`eth_getLogs` spans at most 100 blocks.** A wider range fails before any work with `-32602`. Split the range and retry. Full limits: `references/getlogs.md`.
8. **Never fill a gap with another chain's data.** A token price from one chain is not the price on another; `kiseki_getTokenPrice` fails instead of returning a wrong-chain price, and that failure is the correct answer. A partial list is never returned silently — an incomplete answer fails instead.

## How to make a request

Every call is an HTTP POST to `/{chain}/{key}` with a single JSON-RPC 2.0 object as the body:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
```

- The `id` is echoed in the response.
- A malformed body (not JSON, not an object, no `method` string, or a batch array) is rejected with `-32600`.
- A method no provider on this gateway serves on that chain is rejected before any upstream call, with `-32601` ("method not supported by any configured upstream") and `data: {chain, method, cap: "method"}`.

## Which method do I need?

| I want… | Call |
| --- | --- |
| The latest block, a balance, a contract call, a receipt | Standard `eth_*` (table below) |
| Logs for an address/topic over a block range | `eth_getLogs` — at most 100 blocks per call (see `references/getlogs.md`); or `kiseki_getTokenTransfers` with `fromBlock`/`toBlock` for transfers |
| Token transfers of an address | `kiseki_getTokenTransfers` |
| Transactions of an address | `kiseki_getTransactionsByAddress` |
| All token balances of an address | `kiseki_getAccountBalance` (fails rather than returning a partial list) |
| Native balance only | `kiseki_getNativeBalance` |
| USD price of a token | `kiseki_getTokenPrice` (fails with `-32603` when the token has no price) |
| NFTs of an address / metadata of one NFT | `kiseki_getNFTsByOwner` / `kiseki_getNFTMetadata` |
| Internal transactions (value moved inside contract calls) | `kiseki_getInternalTransactionsByAddress` / `kiseki_getInternalTransactionsByTransaction` |
| Full detail of one transaction / one block | `kiseki_getTransactionByHash` / `kiseki_getBlockByNumber` |
| A quick activity screen before heavy history calls | `kiseki_getAddressCounters` |
| Who created a contract, and at which block | `kiseki_getContractCreation` |
| Execution traces | `trace_block`, `trace_transaction`, `trace_filter`, `debug_traceTransaction` — only on `ethereum`, `optimism`, `bsc`, and only where the gateway has a trace-capable provider configured (otherwise `-32601`, see below) |

## Standard methods

Any standard JSON-RPC method the gateway serves on the chain works. The ones agents ask for most:

| Method | Notes |
| --- | --- |
| `eth_blockNumber` | Current head block. |
| `eth_chainId` | Chain id. |
| `eth_gasPrice` | Current gas price in wei. |
| `eth_getBalance` | Native balance at a block. |
| `eth_call` | Read-only contract call. |
| `eth_getBlockByNumber` | Block by number or tag. |
| `eth_getTransactionByHash` | Transaction by hash, standard shape (includes `nonce`). |
| `eth_getTransactionReceipt` | Receipt, including logs. |
| `eth_getTransactionCount` | Nonce of an address. |
| `eth_getCode` | Deployed bytecode at an address. |
| `eth_estimateGas` | Gas estimate for a call. |
| `eth_getLogs` | Log filter. See `references/getlogs.md` for its limits. |
| `eth_sendRawTransaction` | Broadcast a signed transaction. Non-idempotent: if the broadcast state is unknown, Kiseki answers `-32007` instead of guessing. Check the chain (by nonce or hash) before resending. |
| `trace_block`, `trace_transaction`, `trace_filter` | Execution traces. Served only on `ethereum`, `optimism`, `bsc`, and only where the gateway has a trace-capable provider configured — otherwise `-32601`. |
| `debug_traceTransaction` | Detailed execution trace. Served only on `ethereum`, `optimism`, `bsc`, same condition as above. Requires a tracer in params, e.g. `params: ["0x…", {"tracer": "callTracer"}]` — without one the call fails. |

Upstream errors for standard methods pass through verbatim. Kiseki only adds its own errors for routing, limits, and canonical mapping — see `references/errors.md`. A standard method the gateway does not serve on that chain answers `-32601`; do not retry it there.

## Canonical methods

Thirteen methods, one identical shape on every chain that serves them. Full params, copy-paste examples, and result shapes are in `references/methods.md` — read the section for the method you are calling and copy its example, changing only the values.

| Method | What it returns |
| --- | --- |
| `kiseki_getTokenTransfers` | Token transfers (ERC-20 and native) for an address, newest first. |
| `kiseki_getTransactionsByAddress` | Transactions for an address, newest first. |
| `kiseki_getAccountBalance` | Native balance plus the complete token list. The list is provably complete or the call fails — a partial list is never returned silently. |
| `kiseki_getNativeBalance` | Native-coin balance only, no token list. |
| `kiseki_getTokenPrice` | USD price of a token contract. A token with no price fails with `-32603`, never a price from another chain. |
| `kiseki_getNFTsByOwner` | NFTs owned by an address. |
| `kiseki_getNFTMetadata` | Metadata for one NFT. |
| `kiseki_getInternalTransactionsByAddress` | Internal transactions (value moved inside contract calls) for an address, newest first. |
| `kiseki_getInternalTransactionsByTransaction` | Internal transactions inside one transaction hash. |
| `kiseki_getTransactionByHash` | Full detail of one transaction: status, revert reason, decoded input, and the token transfers inside it. |
| `kiseki_getBlockByNumber` | Full detail of one block. |
| `kiseki_getAddressCounters` | Lightweight activity counts for an address — a screening call before fetching heavy history pages. |
| `kiseki_getContractCreation` | Who created a contract, in which transaction, and at which block. The four creation fields are all present or all `null` (no creation record). |

Not every method exists on every chain. Check `references/chains.md` first: with the standard provider set, five chains serve all thirteen, `bsc` serves nine (a different nine — Blockscout does not serve BSC), and the rest serve nine and no standard methods.

## `eth_getLogs` limits

A log request spans at most **100 blocks**. A range over the ceiling fails pre-flight with `-32602` (`data.reason` is `range_too_large`, `call_budget_exceeded`, or `log_ceiling_exceeded`) and no upstream call is made. Split the range into smaller requests and retry. The merged result holds at most 100,000 logs. Full limits and behaviour are in `references/getlogs.md`.

## Errors

Kiseki answers errors as JSON-RPC 2.0 error objects. HTTP status is 200 for JSON-RPC errors, with one exception: a rate-limited `eth_getLogs` request (`-32005`) answers HTTP 429 with a `Retry-After` header in seconds. A `-32005` from any other method arrives with HTTP 200 and no `Retry-After` header. The full table and retry rules are in `references/errors.md`.

| Code | When | What to do |
| --- | --- | --- |
| `-32000` | Bad client key. | Check the key. |
| `-32600` | Malformed request body or URL — including a batch array. | Fix the request shape; send one object, not an array. |
| `-32602` | Invalid params, or a log range over the ceiling. | Fix the params, or split the range. |
| `-32603` | Kiseki could not produce an answer (e.g. no token price). | For a missing price, nothing to retry. |
| `-32005` | All providers rate-limited. | Wait, then retry. For `eth_getLogs` the gateway answers HTTP 429 with a `Retry-After` header in seconds — wait that long. For other methods the error arrives with HTTP 200 and no `Retry-After` — wait a few seconds, then retry once. |
| `-32601` | Method not supported by any configured upstream on this chain. | Do not retry it; pick a method the chain serves. |
| `-32006` | No provider covering this method is healthy right now (all sick, unsupported, or down). The method itself is served on this chain. | Retry once after a short wait. |
| `-32007` | Broadcast state unknown. | Verify on-chain before resending. |
| `-32008` | Every remaining provider is misconfigured. | Ask whoever runs the gateway to fix it. |

Kiseki itself emits `-32601` when no configured provider serves the method on the chain. A `-32601` can also pass through verbatim from an upstream provider for a standard method — read its message; it usually means that upstream does not serve the method, or that a param (not the method) was bad.

Retrying `-32601`, `-32602`, or `-32603` without changing the request will fail the same way. Only `-32005` has a defined retry (wait, then retry once). `-32006` gets one retry after a short wait; a second `-32006` means the covering providers are still down.

## Which chain supports what

Read `references/chains.md` before a first call on a chain. It lists every chain, which canonical methods exist on it, and whether standard `eth_*` methods work there. Never assume a method works on a chain because it worked on another.

## Common mistakes

- Sending a batch array. Kiseki answers `-32600`. Send one request at a time.
- Sending an `Authorization: Bearer` header or a `?apikey=` query parameter. Auth is the URL path only.
- Guessing params instead of copying the example in `references/methods.md`. Params are strict: one unknown field fails the whole call.
- Using a short chain alias (`eth`, `bnb`, `matic`) instead of the Kiseki chain name (`ethereum`, `bsc`, `polygon`).
- Expecting `nonce` in a canonical transaction. It is not there by design; use `eth_getTransactionByHash`.
- Sending an `eth_getLogs` range over 100 blocks and retrying it unchanged after `-32602`. Split the range first.
- Treating `-32601` as a transient failure. `-32601` means the method is not served on this gateway — do not retry it, pick another method or chain. (A `-32006` is transient: retry it once.)
- Treating a token price from one chain as the price on another. `kiseki_getTokenPrice` fails instead of returning a wrong-chain price; that failure is the correct answer for an unpriced token.
- Filtering results client-side and presenting them as complete. If Kiseki cannot serve a filter, it fails (`-32603`) instead of returning a partial answer — never paper over a failed call with a partial list.
- Calling `debug_traceTransaction` without a tracer. It needs one, e.g. `{"tracer": "callTracer"}`.
- Calling a trace method on a gateway without a trace-capable provider configured and retrying it unchanged. It answers `-32601`; use another method instead.
