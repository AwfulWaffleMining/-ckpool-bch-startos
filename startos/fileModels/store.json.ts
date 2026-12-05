import { FileHelper, z } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

export const shape = z
  .object({
    /* How a found block pays.
     *
     * 'unset' is the SHIPPED state and is not a working configuration: the
     * stratum refuses to accept miners while it holds. A blank address field
     * cannot tell "not finished" from a choice, and the first of those
     * produces a rig that looks healthy right up until a block is found and
     * there is nowhere to pay it.
     *
     * 'address'    pays to one address the operator controls, off this server.
     * 'workerName' stores nothing; each miner sends its address in its
     *              username (ADDRESS.RIG).
     *
     * There is no "node wallet" mode: the node package ships its wallet off,
     * and a payout that depends on it is a mistake this family has already
     * paid for once. */
    payoutMode: z.enum(['unset', 'address', 'workerName']).catch('unset'),
    /* Only populated under 'address'. Validated as CashAddr or legacy
     * mainnet when saved, and decoded again by the stratum at start. */
    payoutAddress: z.string().catch(''),
    /* The `account` half of `account.rig`. A label, never a payout. */
    workerAccount: z.string().catch(''),
    /* Text placed in the coinbase of a block this server finds. Public, on
     * chain, forever. */
    coinbaseTag: z.string().catch('/solo/'),
    vardiffTargetSeconds: z.number().int().min(2).max(120).catch(15),
  })
  .strip()

export const storeJson = FileHelper.json(
  {
    base: sdk.volumes.main,
    subpath: '/store.json',
  },
  shape,
)
