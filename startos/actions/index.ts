import { sdk } from '../sdk'
import { payout } from './payout'

export const actions = sdk.Actions.of().addAction(payout)
