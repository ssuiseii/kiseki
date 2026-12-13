---
name: kiseki-rpc
description: "Send JSON-RPC requests to a running Kiseki proxy — standard eth_* methods, trace_* or debug_* on some chains, and the thirteen canonical kiseki_* methods — with copy-paste examples, per-chain coverage, and best practices for querying efficiently. Use this skill whenever you need onchain data through Kiseki, before making a Kiseki request, fetching eth_getLogs, reading many balances or contract values at once, scanning logs or history, or using any method whose name starts with kiseki_. Never guess the request format, parameter shapes, or which chains a method supports; this skill is the only source of truth, there is no other documentation available to you. Send one request at a time; batch arrays are rejected."
---

# Use a running Kiseki proxy

Kiseki is a self-hosted EVM JSON-RPC gateway: one endpoint for many EVM chains. Standard `eth_*` methods work as usual, and thirteen canonical `kiseki_*` methods return explorer data in one identical shape on every chain that serves them.

This skill is request-only — calling a gateway that is already running, efficiently. It does not cover installing or configuring one. **Everything you need is in this skill and its references**; do not look for the gateway's code or configuration, you do not have it. Coverage here assumes the standard provider set: a method listed here can still be unserved on a particular gateway, which then answers `-32601`, never a wrong-chain answer.

## Before your first call

You need the gateway URL (locally `http://127.0.0.1:8181` by default) and a client key, both from whoever runs the gateway. If you do not have them, ask — never invent a URL, key, or chain name. Health check, no key needed: `curl http://127.0.0.1:8181/healthz` → `{"ok":true}`.

## Core rules

1. **One request per call, never a batch array.** A JSON array (even with one item) is rejected with `-32600`. Many contract reads belong in one multicall `eth_call` — see `references/querying.md`.
2. **Auth is the URL path only:** `POST /{chain}/{key}`. No `Authorization` header, no `?apikey=` — both are ignored or rejected. A wrong key answers `-32000`.
3. **Use Kiseki chain names** (`ethereum`, `base`, `bsc`, `polygon`, `arbitrum`, `optimism`, `zksync`, …; full list in `references/chains.md`). Short aliases (`eth`, `bnb`, `matic`, `arb`) are rejected.
4. **Canonical params are strict:** `params` is an array with exactly one object, and an unknown field fails the whole call with `-32602`. Copy the example in `references/methods.md` exactly; add only fields the method lists.
5. **Check `references/chains.md` before a first call on a chain.** `-32601` (method not supported there) is final — do not retry, pick a method the chain serves. `-32006` (no healthy provider) is the opposite: served, but unhealthy right now — retry once after a short wait.
6. **Results are normalized:** lowercase addresses, minimal hex quantities, amounts as `{value, valueRaw}` strings (never JSON numbers), block-ordered lists newest-first. Canonical transactions carry no `nonce`; use `eth_getTransactionByHash` for one.
7. **`eth_getLogs` range ceilings depend on the filter.** With an `address` or `topics` filter, one request may span up to 10,000 blocks — Kiseki splits it internally and answers with one normal result. Unfiltered requests are capped far lower, per chain (40–1,200 blocks). Either way a request also fails pre-flight with `-32602` when its estimated result would exceed 100,000 logs or 100 upstream calls. Plan scans around those ceilings — see `references/getlogs.md`.
8. **Never fill a gap with another chain's data, and never present a partial list as complete.** `kiseki_getTokenPrice` fails rather than returning another chain's price; an incomplete list fails rather than returning silently truncated. That failure is the correct answer.

## Workflow: plan before you call

Most wasted quota comes from calling first and thinking later. For anything beyond a single lookup:

1. Name the exact data you need — the narrower the question, the cheaper the method that answers it.
2. Check the chain serves it in `references/chains.md`; do not discover coverage by trial and error.
3. Pick the cheapest method that fully answers it (table below), and read the relevant reference before the first call of that kind.
4. Fix the block and, for scans, the resume point up front. Re-asking at a moving `latest` is how answers stop agreeing with each other.

## How to make a request

One HTTP POST to `/{chain}/{key}` with a single JSON-RPC 2.0 object:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
```

The `id` is echoed back. A malformed body (not JSON, not an object, no `method` string, batch array) answers `-32600`. A method no provider on this gateway serves on that chain is rejected before any upstream call with `-32601` and `data: {chain, method, cap: "method"}`.

## Which method do I need?

| I want… | Call |
| --- | --- |
| Latest block, balance, contract call, receipt | Standard `eth_*` |
| Many contract reads at once (balances, reserves, prices) | One multicall `eth_call` — `references/querying.md` |
| Logs for an address/topic over a range | `eth_getLogs` (filtered: up to 10,000 blocks/call, split internally; `references/getlogs.md`), or `kiseki_getTokenTransfers` with `fromBlock`/`toBlock` for transfers |
| Token transfers / transactions of an address | `kiseki_getTokenTransfers` / `kiseki_getTransactionsByAddress` |
| All token balances of an address | `kiseki_getAccountBalance` (complete list or failure, never partial) |
| Native balance only | `kiseki_getNativeBalance` |
| USD price of a token | `kiseki_getTokenPrice` (no price → `-32603`) |
| NFTs of an address / metadata of one NFT | `kiseki_getNFTsByOwner` / `kiseki_getNFTMetadata` |
| Internal transactions | `kiseki_getInternalTransactionsByAddress` / `kiseki_getInternalTransactionsByTransaction` |
| Full detail of one transaction / one block | `kiseki_getTransactionByHash` / `kiseki_getBlockByNumber` |
| Quick activity screen before heavy history | `kiseki_getAddressCounters` |
| Who created a contract, and at which block | `kiseki_getContractCreation` |
| Execution traces | `trace_block`, `trace_transaction`, `trace_filter` — only `ethereum`, `optimism`, `bsc`, `base`; `debug_traceTransaction` also on `polygon`. All only with a trace-capable provider configured (else `-32601`) |

Canonical params, copy-paste examples, and result shapes: `references/methods.md` — copy the example for the method you call, change only the values. With the standard provider set, five chains serve all thirteen canonical methods, `bsc` serves nine (a different nine), and the rest serve nine with no standard methods; `references/chains.md` has the exact split. Never assume a method works on a chain because it worked on another.

Standard methods behave as on any EVM node, with four Kiseki-specific exceptions: the `eth_getLogs` ceiling above; `eth_sendRawTransaction` is non-idempotent and answers `-32007` when the broadcast state is unknown — check the chain by nonce or hash before resending; traces are limited as in the table; `debug_traceTransaction` requires a tracer, e.g. `params: ["0x…", {"tracer": "callTracer"}]`, and fails without one. Upstream errors for standard methods pass through verbatim.

## Query efficiently

Full guidance in `references/querying.md`; the short version:

- **Cheapest method first.** Screen with `kiseki_getAddressCounters` before history; one token balance is one `balanceOf` `eth_call`, not `kiseki_getAccountBalance`; a known transaction's logs come from its receipt, not a scan.
- **Multicall, not many requests.** One call, one block, consistent answers.
- **Filter logs narrowly:** address plus event topic, indexed topics where the event has them, smallest range that can contain the answer. An unfiltered scan is the most expensive query you can make.
- **Pin the block** when several answers must agree, instead of `latest` each time.
- **Cache what cannot change** (receipts, old blocks, bytecode); never cache head, balances, or prices. Checkpoint scans so a restart resumes instead of rescanning.
- **Do not retry errors that cannot succeed** — `-32601`/`-32602` unchanged burns quota for the same answer.

## Errors

HTTP 200 for JSON-RPC errors, except a rate-limited `eth_getLogs` (`-32005`) answers HTTP 429 with `Retry-After` seconds. Full table: `references/errors.md`.

| Code | When | What to do |
| --- | --- | --- |
| `-32000` | Bad client key | Check the key |
| `-32600` | Malformed body/URL, incl. batch array | Fix the shape; one object, not an array |
| `-32601` | Method not supported on this chain | Do not retry; pick a method the chain serves |
| `-32006` | Served, but no provider healthy now | Retry once after a short wait |
| `-32602` | Invalid params, or log range over ceiling | Fix params, or split the range |
| `-32603` | No answer producible (e.g. no token price) | For a missing price, nothing to retry |
| `-32005` | All providers rate-limited | Wait (`Retry-After` for `eth_getLogs`), retry once |
| `-32007` | Broadcast state unknown | Verify on-chain before resending |
| `-32008` | Every remaining provider misconfigured | Ask whoever runs the gateway to fix it |

A `-32601` can also pass through verbatim from an upstream for a standard method — read its message; it usually means that upstream does not serve the method, or a param was bad.

## References

Read the one for the call you are about to make, not all up front:

| File | Read it when… |
| --- | --- |
| `references/methods.md` | Calling a `kiseki_*` method — copy its example params exactly |
| `references/chains.md` | First call on a chain, or a method answered `-32601` |
| `references/querying.md` | Many reads at once, a scan, or any query where cost matters |
| `references/getlogs.md` | Calling `eth_getLogs`, especially over more than a few blocks |
| `references/errors.md` | A call failed and the table above does not settle it |
