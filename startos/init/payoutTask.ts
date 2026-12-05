import { payout } from '../actions/payout'
import { i18n } from '../i18n'
import { sdk } from '../sdk'

/* Hold the service back until the operator has answered the payout question.
 *
 * 'critical' blocks starting. It earns that: mining against an unanswered
 * payout would show accepted shares and a graphed hashrate, and the truth
 * would surface on the one day it costs a block.
 *
 * Satisfied by EITHER real answer, an address or "send it per miner", and
 * declared with 'input-not-matches' so it disappears the moment a choice is
 * saved and comes back by itself if the operator ever returns to 'unset'. */
export const payoutTask = sdk.setupOnInit(async (effects) => {
  await sdk.action.createOwnTask(effects, payout, 'critical', {
    when: { once: false, condition: 'input-not-matches' },
    input: {
      kind: 'partial',
      accept: [
        { payout: { selection: 'address' } },
        { payout: { selection: 'workerName' } },
      ],
      set: { payout: { selection: 'address' } },
    },
    reason: i18n(
      'Choose where a found block pays before mining starts: save a Bitcoin Cash address you control, or decline to store one and have each miner send it. There is no default, because a server mining into nowhere looks exactly like a working one until the day you win.',
    ),
  })
})
