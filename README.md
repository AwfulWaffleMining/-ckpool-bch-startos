# ckpool-bch-startos

A StartOS service package: a **no-fee solo SHA-256d stratum and mining dashboard for Bitcoin Cash**, mining against the operator's own Bitcoin Cash Node.

This file is the technical reference for an agent or administrator working on the package. End-user documentation lives in `instructions.md`; conventions and hard-won constraints live in `AGENTS.md`; outstanding work is tracked in this repository's GitHub issues.

The package id is still `ckpool-bch` and the stratum is still on port 4444, so an installed 1.0.0 (the CKPool release) updates in place. Nothing here is CKPool any more: the stratum is `stratum/sha256d-solo.mjs`, written for this package.

## What it is

| package                                    | role                                                    |
| ------------------------------------------ | ------------------------------------------------------- |
| `bitcoin-cash-startos` (id `bitcoin-cash`) | the node: block templates, block submission, chain data |
| this one                                   | the stratum miners connect to, plus the dashboard       |

The node is a required dependency. It must be **running and synced** (its `bitcoind` and `sync` health checks), AND it must be **sharing its RPC**, which is a separate toggle (see Credentials).

**Solo, single chain, no fee.** A block this server finds pays 100% of the coinbase to the operator's address. Bitcoin Cash does not merge mine, so there is one template, one target and one submission path.

**Node-only wallet policy.** This package never pays into a wallet on the node, and has no feature that assumes one. Payouts go to an address the operator holds keys for elsewhere.

## Layout

| path                                               | role                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------- |
| `stratum/sha256d-solo.mjs`                         | the stratum server. Zero runtime dependencies (`node:` builtins only)             |
| `dashboard/main.go`                                | collector and JSON API. Go standard library only                                  |
| `dashboard/index.html`                             | the page. One file, no external requests. Bundled OFL fonts in `dashboard/fonts/` |
| `startos/utils.ts`                                 | ids and ports. The node's are imported FROM `bitcoin-cash-startos`, never copied  |
| `startos/dependencies.ts`                          | the node dependency, plus the critical task asking it to share RPC                |
| `startos/actions/payout.ts`                        | the Payout action: where blocks pay, worker name, coinbase tag                    |
| `startos/init/payoutTask.ts`                       | the critical start-gate task for Payout                                           |
| `startos/cashaddr.ts`                              | address validation used by the action and the migration                           |
| `startos/versions/current.ts`                      | 2.0.0:0 and the migration from the CKPool 1.0.0 release                           |
| `scripts/i18n-dict.mjs`, `scripts/i18n-verify.mjs` | `npm run i18n` / `npm run i18n:check`                                             |

## Ports

| port | where                                                        | what                                                                  |
| ---- | ------------------------------------------------------------ | --------------------------------------------------------------------- |
| 4444 | `main` host, exported as interface `stratum` (`stratum+tcp`) | stratum v1, plaintext TCP. External port pinned to 4444               |
| 8080 | `main` host, exported as interface `ui`                      | the dashboard                                                         |
| 3334 | 127.0.0.1 inside the container only                          | the stratum's stats API (`/stats`, `/health`); the dashboard reads it |

The UI and the stratum share ONE MultiHost, so the hostname the operator opened the dashboard on is an address the stratum answers on; the "How to connect" tab builds the pool URL from it.

## Credentials

**None are stored, issued or displayed.** The node's main volume is mounted read-only at subpath `rpc` (its cookie directory) on `/deps/bitcoin-cash`, and both processes read `/deps/bitcoin-cash/.cookie` fresh on every RPC call. The node rewrites the cookie on each start.

The RPC address comes from `sdk.host.getBridgeAddress` on the node's `rpc` host. That host exists only while the node's **Share RPC with other packages** (`shareRpc`) setting is on. When it is off, `getBridgeAddress` returns null even though the node is running and synced, and this service fails to start with a message naming the switch. `dependencies.ts` raises a CRITICAL task on the node's `config` action (replay id `bitcoin-cash:config`) with `input-not-matches` / `{ shareRpc: true }`. That task asks the operator; it changes nothing on its own.

## Payout modes

Stored in `store.json` (`payoutMode`), set by the Payout action:

| mode         | stratum                             | username miners send                                                             |
| ------------ | ----------------------------------- | -------------------------------------------------------------------------------- |
| `unset`      | stats API only; port 4444 NOT bound | n/a. The Payout task blocks start until a real choice is saved                   |
| `address`    | pays the stored address             | `WORKER.RIG` (any label; it never affects payout)                                |
| `workerName` | stores nothing                      | `BCH_ADDRESS.RIG`, decoded per connection; a bad address is refused at authorize |

Accepted addresses: CashAddr P2PKH, P2SH and P2SH32 (with or without the `bitcoincash:` prefix), and legacy `1…`/`3…`. Mainnet only in the package. The stratum also accepts `bchtest:`/`bchreg:` on test networks for its self-test.

Password options: `d=N` sets the starting difficulty, rounded to a power of two (vardiff corrects from there). Join options with `_`, not `,`.

## Protocol

- **SHA-256d, difficulty 1 = `0xffff << 208`, i.e. 2^32 hashes per difficulty-1 share.** Hashrate = shares × difficulty × 2^32 / seconds.
- **Version rolling (BIP310)** via `mining.configure`, mask `0x1fffe000`. The miner's `vbits` (6th submit param) are applied inside the mask; bits outside it are refused.
- Also handled: `mining.subscribe`, `mining.authorize`, `mining.submit`, `mining.extranonce.subscribe`, `mining.suggest_difficulty`. Extranonce1 is 4 bytes and extranonce2 is 4 bytes.
- Templates: `getblocktemplate [{}]`. Tip changes are detected by polling `getbestblockhash` every second, with a full template refresh at least every 30 s. There is no ZMQ dependency.
- The coinbase is padded to the 100-byte minimum transaction size. Transaction order (CTOR) is taken from the template as given.
- Vardiff targets one share per `vardiffTargetSeconds` (default 15). It starts at 2^13 and caps at 2^34.
- Jobs are keyed by payout address; at most 8 distinct addresses (`JobManager.MAX_TARGETS`).

## Dashboard API

`/dash/summary`, `/dash/workers`, `/dash/blocks`, `/dash/history`, `/dash/shares`, `/dash/export.csv`, `/health`. Persistent state is `/data/dashboard/stats.json` (`storeVersion` 1). The collector polls the node every 30 s and reports it unreachable only after failures have lasted `nodeGrace` (75 s), keeping the last good chain facts until then; `node.checked` is false until the first poll finishes. A block counts as orphaned only when `getblock` on its own hash reports `confirmations == -1`. A failed lookup is not an orphan.

## Building and testing

```bash
npm ci
npm run check            # tsc
npm run i18n:check       # dictionary current, every language complete
node stratum/sha256d-solo.mjs --meter      # pure checks, no daemon
node stratum/sha256d-solo.mjs --selftest   # mines real blocks on a BCHN regtest (needs RPC_* env and a connected peer)
cd dashboard && go vet ./... && go build .
make                     # docker build + s9pk pack (what CI runs)
```

On BCHN regtest, `getblocktemplate` refuses with `-9 "Bitcoin is not connected!"` until a second node is connected as a peer.

## Status

Verified on Bitcoin Cash Node 29.2.0 regtest with `--selftest`:

- Blocks are accepted with and without version rolling, including a block with transactions besides the coinbase.
- The block header carries the version the miner hashed.
- The coinbase pays the configured address, and its script matches the node's own `validateaddress` for CashAddr.
- An unknown job and version bits outside the mask are refused.

**Not verified:**

- Real ASIC firmware (prevhash word order and version rolling exactly as shipped firmware sends them).
- Legacy-address decoding against the node itself (BCHN's `getnewaddress` returns CashAddr; legacy is covered by spec vectors only).
- The 1.0.0 → 2.0.0 migration on a real StartOS box.
