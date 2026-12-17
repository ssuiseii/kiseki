# Canonical methods

Thirteen methods, one identical shape on every chain that serves them. Each section gives the params, a copy-paste request, and the result shape. Copy the example and change only the values. Params are strict: an unknown field fails the call with `-32602`.

Whether a method exists on your chain is in `chains.md` — check there before calling a method on a chain you have not used before.

## Shared rules

- `params` is an array with exactly one object.
- Addresses in results are lowercase. Hex quantities are minimal (`0x` + no leading zeros, `0x0` for zero).
- Amounts are `{value, valueRaw}` strings: `value` is the human-readable decimal string, `valueRaw` the raw integer as minimal hex.
- Lists ordered by block are newest-first: `blockNumber` descending, then `transactionIndex`, `logIndex`, `index` descending.
- Paging is `nextPage` (opaque string, or `null` when there is no further page). Pass it back unchanged. `pageSize` is 1–1000.
- A block reference is a tag (`latest`, `earliest`, `pending`, `safe`, `finalized`) or a hex quantity (`0x…`).
- `chain` in a response is the Kiseki chain name, never a short alias. Canonical transactions carry no `nonce`.

## `kiseki_getTokenTransfers`

Token transfers (ERC-20 and native) for an address, newest first.

Params: `address` (required), `contract` (one token contract), `fromBlock`, `toBlock`, `pageSize`, `nextPage`.

The `contract` filter is accepted by the schema but no provider currently serves it: a request with `contract` set fails with `-32006` (`kiseki_getTokenTransfers with the contract param is not supported on <chain>`), deterministically — retrying the same request does not help. To get one token's transfers for an address, page this method without `contract` and keep the transfers whose `contract` field matches (native-coin transfers have no `contract` field); page until `nextPage` is `null` for a complete set. When the token and block range are known, `eth_getLogs` on the token contract with the `Transfer` topic is usually cheaper (see `getlogs.md`).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTokenTransfers",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "fromBlock":"0x0","toBlock":"latest","pageSize":10}]}
```

Result: `{chain, transfers, nextPage}`. Each transfer: `{transactionHash, blockNumber, logIndex?, from, to, contract?, value: {value, valueRaw}, timestamp?}`. `contract` is absent for a native-coin transfer.

```json
{"jsonrpc":"2.0","id":1,"result":{
  "chain":"ethereum",
  "transfers":[{
    "transactionHash":"0x9e6d5e5c2d4a0f1e8b7c6d5a4f3e2d1c0b9a897867564534231201fedcba",
    "blockNumber":"0x13a9c10","logIndex":12,
    "from":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
    "to":"0x0000000000000000000000000000000000000000",
    "contract":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    "value":{"value":"1.5","valueRaw":"0x14d1120d7b160000"}}],
  "nextPage":null}}
```

## `kiseki_getTransactionsByAddress`

Transactions for an address, newest first.

Params: `address` (required), `fromBlock`, `toBlock`, `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTransactionsByAddress",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, transactions, nextPage}`. Each transaction: `{hash, blockNumber, from, to, value: {value, valueRaw}, timestamp?}`. `to` is `null` for a contract-creation transaction.

## `kiseki_getAccountBalance`

Native balance plus the complete token list for an address. The list is provably complete or the call fails — a partial list is never returned silently.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getAccountBalance",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, balance: {value, valueRaw}, tokens}`. Each token: `{contract, symbol?, decimals?, balance: {value, valueRaw}}`.

## `kiseki_getNativeBalance`

Native-coin balance only, no token list. Use this when the chain serves the native balance but not a complete token list.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNativeBalance",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, balance: {value, valueRaw}}`.

## `kiseki_getTokenPrice`

USD price of a token contract.

Params: `contract` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTokenPrice",
 "params":[{"contract":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}]}
```

Result: `{chain, contract, priceUsd, updatedAt}`. `priceUsd` is a decimal string, never a float; `updatedAt` is an ISO-8601 instant. A token with no price fails with `-32603`, `data: {reason: "price_not_available", contract, chain}` — never a price from another chain, never a silently wrong price.

## `kiseki_getNFTsByOwner`

NFTs owned by an address.

Params: `owner` (required), `contract` (one collection), `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNFTsByOwner",
 "params":[{"owner":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, nfts, nextPage}`. Each NFT: `{contract, tokenId, tokenType?, balance?, name?, image?, collection?}`. `tokenId` is a decimal string. `tokenType` is `ERC721` or `ERC1155`; `balance` appears for ERC-1155 only.

## `kiseki_getNFTMetadata`

Metadata for one NFT.

Params: `contract` (required), `tokenId` (required, decimal string).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNFTMetadata",
 "params":[{"contract":"0x06012c8cf97bead5deae237070f9587f8e7a266d",
            "tokenId":"1"}]}
```

Result: `{chain, contract, tokenId, name?, image?, collection?}`.

## `kiseki_getInternalTransactionsByAddress`

Internal transactions (value moved inside contract calls) for an address, newest first.

Params: `address` (required), `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getInternalTransactionsByAddress",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, internalTransactions, nextPage}`. Each internal transaction: `{transactionHash, blockNumber, transactionIndex, index, from, to, createdContract, value: {value, valueRaw}, gasLimit, type, success, error, timestamp?}`. For contract creation `to` is `null` and `createdContract` carries the created address (it stays `null` when the creation failed). `success` is always `true` and `error` always `null` in current responses, even for internal calls that reverted — never use them to detect a reverted internal call; use `trace_transaction` or `debug_traceTransaction` with `callTracer` when frame-level failure matters. `timestamp` may be absent. `type` is the call kind (`call`, `delegatecall`, `staticcall`, `create`, `create2`, `selfdestruct`, …). Precompile calls are not listed. Items are newest-first; `index` numbers the calls of one transaction in execution order starting at 1.

## `kiseki_getInternalTransactionsByTransaction`

Internal transactions inside one transaction hash.

Params: `transactionHash` (required), `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getInternalTransactionsByTransaction",
 "params":[{"transactionHash":"0xc1265d81693e2341ab603a811c36df08ad3f56be54e46be65a10581f334f377e"}]}
```

Result: `{chain, transactionHash, internalTransactions, nextPage}`, with the same item shape as `kiseki_getInternalTransactionsByAddress`.

## `kiseki_getTransactionByHash`

Full detail of one transaction: status, revert reason, decoded input, and the token transfers inside it.

Params: `transactionHash` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTransactionByHash",
 "params":[{"transactionHash":"0xc1265d81693e2341ab603a811c36df08ad3f56be54e46be65a10581f334f377e"}]}
```

Result: `{chain, transaction}`. The transaction carries `hash`, `blockNumber`, `from`, `to`, `value`, `timestamp?`, `status`, `result`, `revertReason`, `gasPrice?`, `gasUsed?`, `gasLimit?`, `fee?`, `confirmations?`, `method?`, `decodedInput?`, `tokenTransfers`, and `tokenTransfersOverflow?` (true when the transfer list was truncated upstream).

## `kiseki_getBlockByNumber`

Full detail of one block.

Params: `blockNumber` (required, hex quantity).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getBlockByNumber",
 "params":[{"blockNumber":"0x13a9c10"}]}
```

Result: `{chain, block}`. The block carries `height`, `hash`, `parentHash`, `timestamp`, `miner`, `gasUsed`, `gasLimit`, `transactionsCount`, `internalTransactionsCount`, `withdrawalsCount`, `size`, and `baseFeePerGas?`.

## `kiseki_getAddressCounters`

Lightweight activity counts for an address — a screening call before fetching heavy history pages.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getAddressCounters",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, transactionsCount, tokenTransfersCount, gasUsageCount, validationsCount}`. Counts are decimal strings.

## `kiseki_getContractCreation`

Who created a contract, in which transaction, and at which block.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getContractCreation",
 "params":[{"address":"0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f"}]}
```

Result: `{chain, address, creator, creationTransactionHash, blockNumber, timestamp}`. The four creation fields are all present or all `null`, never a partial record. All `null` means there is no creation record for the address — an externally owned account, an unused address, and a genesis or predeployed contract all answer that way, so `null` is not proof that the address is not a contract. `blockNumber` is a hex quantity; `timestamp` is an ISO-8601 instant.

## Token contract addresses

A token contract address must come from the operator — never guess one. A guessed address returns the wrong token's data or a `-32603` price failure, and nothing in the response will tell you it was wrong.
