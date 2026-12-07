# AGENTS.md

This is a StartOS service-package repository. It builds a `.s9pk` for StartOS.

Develop it inside a StartOS packaging workspace created by `start-cli s9pk init-workspace`, which provides the packaging guide and agent context one level up. If you're reading this in a bare clone with no workspace, the full guide is at <https://docs.start9.com/packaging>.

**Start every task at the recipe index. (inherited)** It is at `../start-technologies/projects/start-sdk/docs/src/recipes.md` (or <https://docs.start9.com/packaging/recipes.html>). A package you reach by grepping may be non-conformant; the recipe outranks it.

Keep `README.md` (technical reference for an AI support or administering agent) and `instructions.md` (end-user docs) in sync with your changes. Don't record work in the repo: no `TODO.md`, no `NOTES.md`, no `PLAN.md`. What you verified belongs in the commit message; what's outstanding belongs in a GitHub issue.

## What this is

A solo SHA-256d stratum and dashboard for Bitcoin Cash, mining against the operator's own `bitcoin-cash-startos` node, with no fee. It is a single-chain port of `dogeltc-dashboard-startos`. Rules marked **(inherited)** were paid for there, in `quai-dashboard-startos`, or in the node packages.

## SHA-256d and Bitcoin Cash specifics

- **SHA-256d difficulty 1 is `0xffff << 208`: 2^32 hashes per difficulty-1 share, NOT scrypt's 2^16.** Exactly 2^48/65535 ≈ 4,295,032,833; the code uses 2^32 for hashrate, as every SHA-256 pool does. Both the share target and the node's RPC `difficulty` use this scale, so no rescaling factor exists here. Do not port `rpcDiffToShareUnits` from the scrypt stratum.
- **Version rolling (BIP310) is required for modern ASICs.** Negotiated by `mining.configure`, mask `0x1fffe000`. The header version is `(job.version & ~mask) | (vbits & mask)`, and a submit whose `vbits` set bits outside the negotiated mask is refused. The header sent to `submitblock` must carry the version the miner hashed; `--selftest` checks this against the node.
- **The coinbase is padded to at least 100 bytes (`MIN_TX_SIZE`).** Bitcoin Cash has required a 100-byte minimum transaction size since 2018, relaxed to 65 bytes in May 2023. Padding to 100 satisfies both, and costs nothing. A coinbase under the minimum makes a block that looks fine and is rejected.
- **Transaction order comes from the template (CTOR).** Never re-sort.
- **CashAddr is decided by its prefix and checksum, never by the shape of the string.** The 40-bit polymod includes the prefix (low 5 bits of each character, then a 0). Type 0/2 is P2PKH and 1/3 is P2SH: a 20-byte hash is P2SH, a 32-byte hash is P2SH32 (`OP_HASH256 <32> OP_EQUAL`). A P2SH address that falls through to the P2PKH branch wraps a script hash in an output nobody holds a key for: the block is valid, the node accepts it, the coins are gone. **(inherited, in spirit, from the P2SH version-byte bug in dogeltc)**
- **A prefixed address on the wrong network is an error, not a guess.** `bchtest:` on mainnet is refused rather than stripped.
- **BCHN's `getblocktemplate` needs a connected peer, even on regtest.** It returns `-9 "Bitcoin is not connected!"` otherwise. The self-test setup runs two nodes for this reason.

## Package rules

- **Ids, ports and health-check ids come from the node package, never a local copy. (inherited)** `startos/utils.ts` imports `bitcoin-cash-startos/startos/utils`, so a rename there fails this build instead of the runtime. The node's `config` action is imported the same way for the Share RPC task.
- **The node must also be SHARING its RPC, and `checkDependencies` does not cover that. (inherited)** With `shareRpc` off, `getBridgeAddress` answers null: the node is running, synced, satisfies every dependency check, and is unreachable. `dependencies.ts` raises a CRITICAL task on the node's `config` action with `input-not-matches`. Never change the node's settings directly; the task asks.
- **The node must be running AND synced.** The dependency names both its `bitcoind` and `sync` health checks. `main.ts` calls `dependencies.check(...).throwIfNotSatisfied()` before anything else, so a stratum never builds work on an unvalidated chain.
- **No credential is stored anywhere. (inherited)** Only the node's `rpc` cookie subdirectory is mounted, read-only. The cookie is read FRESH on every call and never cached, because the node rewrites it on every start.
- **Never add a "pay into the node's wallet" mode. (inherited)** The node package is node-first and its wallet is off by default. A payout path that depends on it fails asymmetrically and silently.
- **Three payout modes, and only `unset` holds the port closed. (inherited)** `address` pays the stored address; `workerName` stores nothing and decodes `BCH_ADDRESS.RIG` per connection; `unset` serves the stats API only. A server that accepts miners and hands out work it cannot pay for is worse than one that is plainly off.
- **The payout question is a CRITICAL start-gate task, declared with `input-not-matches`, never cleared by hand. (inherited)** Either real answer satisfies it.
- **The payout action's `allowedStatuses` MUST stay `'any'`. (inherited)** It is run while the service is stopped by its own gate; any narrower status deadlocks the package.
- **The prefill returns a concrete variant, never null. (inherited)** The gate compares against it.
- **Parse a supplied payout INSIDE the try that answers the miner, and never fall back to the configured address. (inherited)** An escaped exception leaves the authorize unanswered, which looks like a dead pool. A supplied address that does not decode is refused.
- **The worker name is a LABEL and never influences where money goes. (inherited)** Patterned to exclude `.`.
- **Cap distinct payout targets at 8. (inherited)** The username is attacker-controlled on the LAN.
- **A port the stratum listens on is NOT a port miners can reach. (inherited)** `setInterfaces` must `bindPort` AND `export` it. Grep `utils.ts` for exports that nothing imports.
- **Bind the stratum on the SAME MultiHost as the UI. (inherited)** The Connect tab builds the pool URL from `location.hostname`.
- **The stats API binds 127.0.0.1 only. (inherited)**
- **Keep the stratum's zero runtime dependencies. (inherited)**
- **Join password options with `_`, never `,`. (inherited)** Avalon firmware rejects a comma.
- **Keep the page free of external requests. (inherited)** No CDNs, no web fonts, no charting libraries. The bundled fonts are SIL OFL. Only `scripts/make-dashboard-preview.sh` adds web fonts, for the standalone preview, which never ships.
- **Bump `storeVersion` when a stored field's MEANING changes. (inherited)** `Best` only ever goes up, so a record on the wrong scale is permanent.
- **Never let two saves of `stats.json` run at once. (inherited)** The temp name carries the pid.
- **One failed node poll is not an outage.** The collector reports the node unreachable only after RPC failures have lasted `nodeGrace` (75 s), and keeps the last good chain facts meanwhile. Reporting every failed poll flashed "Node unreachable" on a healthy, synced node. Before the first poll finishes, `node.checked` is false and the page says "checking", rather than reading the zero value as unreachable.
- **A failed block lookup is NOT evidence of an orphan. (inherited)** Only `confirmations == -1` on our own hash is.
- **Every Docker smoke test is wrapped in `timeout` and joined with `&&`. (inherited)** A build step that can hang is worse than one that can fail.
- **getDefaultString charsets are COMMA-SEPARATED ranges (`'a-z,A-Z,0-9'`). (inherited)** None are used here yet; call any generator once in a scratch script before trusting it.
- **`assets/` must contain at least one file; commit `package-lock.json`. (inherited)**
- **i18n ids are STABLE and must never be renumbered. (inherited)** `npm run i18n` only appends. `npm run i18n:check` fails on a stale dictionary, a missing id or mismatched `${placeholders}`. The translations have not had a native speaker's review.
- **Never shorten `sigtermTimeout`, never add `curl --retry`, never pass `-daemon`. (inherited)** None apply directly today; keep it that way.
- **CI validates what no local check does. (inherited)** `npm run check` passing says nothing about whether the Docker build or `s9pk pack` works.

## Testing

```bash
node stratum/sha256d-solo.mjs --meter      # pure checks, no daemon
node stratum/sha256d-solo.mjs --selftest   # BCHN regtest: mines blocks with and without version rolling
cd dashboard && go vet ./... && go build .
npm run check && npm run i18n:check && npx prettier --check startos
```

`--selftest` needs `RPC_HOST`, `RPC_PORT` and `RPC_COOKIE` pointing at a regtest BCHN with one connected peer. It checks the payout script against the node's `validateaddress` and includes negative controls: an unknown job, and version bits outside the mask.
