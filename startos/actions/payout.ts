import { randomBytes } from 'node:crypto'
import { bchAddressProblem } from '../cashaddr'
import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import { sdk } from '../sdk'

const { InputSpec, Value, Variants } = sdk

/* The action id 'payout' is what init/payoutTask.ts raises a task against. */
export const payout = sdk.Action.withInput(
  'payout',

  async ({ effects }) => ({
    name: i18n('Payout'),
    description: i18n(
      'Decide where a found block pays. Mining does not start until this is set.',
    ),
    warning: i18n('Saving restarts the service if it is running.'),
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),

  InputSpec.of({
    payout: Value.union({
      name: i18n('Where blocks pay'),
      description: i18n(
        'This has no working default on purpose. Choosing deliberately is what stops a half-finished setup from mining into nowhere.',
      ),
      warning: null,
      default: 'unset',
      variants: Variants.of({
        unset: {
          name: i18n('Not chosen yet — mining is disabled'),
          spec: InputSpec.of({}),
        },
        address: {
          name: i18n('Pay to an address I control'),
          spec: InputSpec.of({
            payoutAddress: Value.text({
              name: i18n('Bitcoin Cash address'),
              description: i18n(
                'Where a found block pays, from a wallet you hold. CashAddr (bitcoincash:q…) or legacy (1… or 3…).',
              ),
              required: true,
              default: null,
              placeholder: 'bitcoincash:q…',
              patterns: [
                {
                  regex:
                    '^((bitcoincash:)?[qpzrQPZR][02-9ac-hj-np-zAC-HJ-NP-Z]{41,111}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$',
                  description: i18n(
                    'Must be a Bitcoin Cash mainnet address: bitcoincash:q…, or a legacy address starting with 1 or 3.',
                  ),
                },
              ],
            }),
          }),
        },
        workerName: {
          name: i18n('Do not store my address on this server'),
          spec: InputSpec.of({}),
        },
      }),
    }),

    workerAccount: Value.text({
      name: i18n('Worker name'),
      description: i18n(
        'The part of your miners’ username before the dot: a label for this server, never a payout. Leave it blank and one is generated. Each rig then adds its own suffix, such as yourname.s21.',
      ),
      required: false,
      default: null,
      patterns: [
        {
          // No dot: that separates account from rig.
          regex: '^[A-Za-z0-9_-]{1,32}$',
          description: i18n(
            'Letters, numbers, underscore and hyphen only, up to 32 characters.',
          ),
        },
      ],
    }),

    coinbaseTag: Value.text({
      name: i18n('Coinbase tag'),
      description: i18n(
        'Text written into any block this server finds. It is public and permanent. Leave blank for none.',
      ),
      required: false,
      default: '/solo/',
      patterns: [
        {
          regex: '^[ -~]{0,40}$',
          description: i18n('Plain ASCII, up to 40 characters.'),
        },
      ],
    }),
  }),

  async ({ effects }) => {
    const s = await storeJson.read().once()
    const common = {
      workerAccount: s?.workerAccount || null,
      coinbaseTag: s?.coinbaseTag ?? '/solo/',
    }
    /* Always a concrete variant, never null, so the start-gate task in
     * init/payoutTask.ts has a real value to compare against. */
    if (s?.payoutMode === 'address') {
      return {
        payout: {
          selection: 'address' as const,
          value: { payoutAddress: s.payoutAddress },
        },
        ...common,
      }
    }
    if (s?.payoutMode === 'workerName') {
      return {
        payout: { selection: 'workerName' as const, value: {} },
        ...common,
      }
    }
    return { payout: { selection: 'unset' as const, value: {} }, ...common }
  },

  async ({ effects, input }) => {
    const existing = await storeJson.read().once()
    const coinbaseTag = input.coinbaseTag ?? ''
    /* The operator's own name wins; otherwise keep the one generated before.
     * Regenerating on every save would rename every rig behind their back. */
    const workerAccount =
      input.workerAccount?.trim() ||
      existing?.workerAccount ||
      `bch${randomBytes(3).toString('hex')}`

    const sel = input.payout.selection
    if (sel === 'unset') {
      await storeJson.merge(effects, {
        payoutMode: 'unset',
        payoutAddress: '',
        workerAccount,
        coinbaseTag,
      })
      return {
        version: '1' as const,
        title: i18n('Mining stays disabled'),
        message: i18n(
          'No payout destination is set, so the stratum will not accept miners. Choose one when you are ready.',
        ),
        result: null,
      }
    }

    if (sel === 'workerName') {
      await storeJson.merge(effects, {
        payoutMode: 'workerName',
        payoutAddress: '',
        workerAccount,
        coinbaseTag,
      })
      return {
        version: '1' as const,
        title: i18n('Nothing stored — set each miner’s username'),
        message: i18n(
          'No address is kept on this server. Each miner must authorize with your address in its username, changing only the part after the dot per rig. The stratum decodes it and refuses a miner whose address is wrong, so a typo is caught at connect rather than when a block is found. Stratum is plaintext: the address crosses your network on every reconnect.',
        ),
        result: {
          type: 'single' as const,
          value: 'bitcoincash:YOUR_ADDRESS.rig1',
          copyable: true,
          masked: false,
          qr: false,
          launchable: false,
        },
      }
    }

    const payoutAddress = input.payout.value.payoutAddress.trim()
    const problem = bchAddressProblem(payoutAddress)
    if (problem) {
      throw new Error(i18n('That address ${problem}.', { problem }))
    }
    await storeJson.merge(effects, {
      payoutMode: 'address',
      payoutAddress,
      workerAccount,
      coinbaseTag,
    })
    return {
      version: '1' as const,
      title: i18n('Payout address saved'),
      message: i18n(
        'Every block this server finds pays that address. Point your miners at this username, changing the part after the dot per rig.',
      ),
      result: {
        type: 'single' as const,
        value: `${workerAccount}.rig1`,
        copyable: true,
        masked: false,
        qr: false,
        launchable: false,
      },
    }
  },
)
