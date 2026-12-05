# Updating

## What this package tracks

1. **The node package's published ids.** `startos/utils.ts` imports host id, port, volume, cookie path and health-check ids from `bitcoin-cash-startos` over an npm git dependency, and `dependencies.ts` imports its `config` action. A rename there fails THIS build rather than the runtime, which is the point.
2. **The node's RPC surface.** The stratum calls `getblocktemplate`, `getbestblockhash`, `submitblock` and `validateaddress` (self-test only). The dashboard calls `getblockchaininfo`, `getnetworkhashps` and `getblock`.
3. **The stratum's own stats API**, which the dashboard polls. The shapes in `dashboard/main.go` must match what `stratum/sha256d-solo.mjs` emits.

## When the node package changes

Land the node change first, then refresh this lockfile. `npm ci` installs whatever commit the lock names, and `npm update` does NOT move a git dependency. While the node's review branch is unmerged, `package.json` points at `#review-fixes`; switch it to `#main` once that merges.

Raise `minVersion` in `startos/utils.ts` when a node change is required rather than merely available.

## When Bitcoin Cash Node releases a new version or upgrade

Read the release notes for anything this depends on:

- **Consensus upgrades (each May).** Watch for new transaction size limits, new opcodes or output types that affect address decoding, and header or coinbase rules.
- **`getblocktemplate` fields.** The stratum reads `version`, `previousblockhash`, `transactions[].data/hash`, `coinbasevalue`, `bits`, `curtime`, `mintime` and `height`.
- **Address formats.** A new CashAddr type means a new script derivation. Confirm it against the node's `validateaddress` in `--selftest`.
- **The node's expiry.** BCHN releases carry an end-of-support date; the node package tracks that, not this one.

Then run `--selftest` against regtest before trusting any of it.

## When the stratum's stats API changes

`dashboard/main.go` decodes it into typed structs, so a renamed field becomes a zero value rather than an error. Change both sides in the same commit, and check that these endpoints still return 200:

```
/dash/summary  /dash/workers  /dash/blocks  /dash/history  /dash/shares
```

## Bumping the package version

Increment the `:N` suffix in `startos/versions/current.ts`, and add a new version file if the change needs a migration. StartOS refuses to sideload the same version string again.

The `main` volume persists across revisions, so recorded blocks and hashrate history survive an update.
