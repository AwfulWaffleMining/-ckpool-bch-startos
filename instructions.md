# BCH Solo Mining

Mine Bitcoin Cash solo, against your own node, with no pool and no fee. If one of your miners finds a block, the whole reward goes to your address.

Solo mining is a lottery. With a few terahashes against the whole Bitcoin Cash network, you may wait years for a block or never find one. The dashboard shows your real odds so you can decide whether that suits you.

## Before you start

1. Install **Bitcoin Cash Node** and let it finish syncing. This service will not start until the node is fully synced.
2. On the node, open **Settings**, turn on **Share RPC with other packages** and save. Without this, the node is running but this service cannot reach it. StartOS shows a task for it when you install this service.
3. Have a Bitcoin Cash address from a wallet you control (for example `bitcoincash:q…`). This package does not use a wallet on the node.

## Setting it up

Run the **Payout** action. Mining does not start until you choose one of these:

- **Pay to an address I control.** Enter your Bitcoin Cash address. Every block pays it. Your miners then use any username you like, such as `yourname.s21`.
- **Do not store my address on this server.** Nothing is saved. Each miner must use your address as its username, such as `bitcoincash:qyouraddress.s21`. A mistyped address is refused when the miner connects. Stratum is not encrypted, so the address crosses your network each time a miner reconnects.

You can also set a **worker name** (a label for this server) and a **coinbase tag**: text written publicly into any block you find. The default is `/solo/`.

## Pointing your miners at it

Open the dashboard and go to **How to connect**. It builds the settings for you:

- **Pool URL:** `stratum+tcp://<your server address>:4444`
- **Username:** as described above
- **Password:** anything. `x` works. To set a starting difficulty, use `d=` followed by a number, such as `d=65536`.

Bitaxe, Antminer, Whatsminer and Avalon miners all use the same three fields.

## What you should expect

- Shares start arriving within a minute or two. The miner adjusts its difficulty until it sends about one share every 15 seconds.
- The hashrate figure settles after a few minutes. Short windows are noisy, so trust the longer averages.
- A found block shows on the **Earnings** tab immediately. It becomes spendable after 100 confirmations, about 17 hours.

## Reading the dashboard

- **Dashboard:** your hashrate over time. **Closest you have come** is your best share as a fraction of the network target: 100% would be a block. **How far shares get** shows the spread.
- **Workers:** each miner, with its hashrate, difficulty and when it last sent a share.
- **Earnings:** blocks found, coins matured, your chance of a block in a year at your current hashrate, and a CSV export.
- **How to connect:** the settings for your miners.

## If something looks wrong

- **"The Bitcoin Cash node is not sharing its RPC"**: turn on Share RPC in the node's Settings, save, then start this service again.
- **The service will not start and a Payout task is shown:** run the Payout action and choose one of the two options.
- **Miners cannot connect:** check that they use port 4444 and the address shown in **How to connect**, and that the Stratum health check says "Accepting miners".
- **A miner is refused at login in "do not store" mode:** its username must start with a valid Bitcoin Cash address, followed by a dot and a name.

Updating from the old CKPool version keeps your payout address if it is valid. Port 4444 stays the same, so miners don't need reconfiguring.
