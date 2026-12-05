import { config as nodeConfig } from 'bitcoin-cash-startos/startos/actions/config'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { node } from './utils'

/**
 * The Bitcoin Cash node must be installed, running AND synced.
 *
 * `healthChecks` lists checks that must be PASSING, so naming the node's
 * `sync` check is what makes "fully synced" a dependency rather than a hope:
 * a stratum building work on a chain it has not finished validating has its
 * miners hashing on a fork.
 *
 * Running and synced is still not reachable. The node binds its RPC beyond
 * loopback only while its own "Share RPC" setting is on, which defaults to
 * off and which StartOS does not treat as part of this dependency. So the
 * dependency carries a CRITICAL task on the node's Settings action asking for
 * it. 'input-not-matches' makes the task vanish once sharing is on and come
 * back by itself if it is ever turned off. This package never changes the
 * node's settings itself; the operator approves it there.
 */
export const dependencies = sdk.Dependencies.of().addDependency(
  sdk.Dependency.required(node.packageId, {
    description: i18n(
      'Every block template comes from this node, and found blocks are submitted to it. Must be fully synced, with Share RPC turned on.',
    ),
    metadata: {
      title: 'Bitcoin Cash Node',
      icon: 'https://raw.githubusercontent.com/AwfulWaffleMining/bitcoin-cash-startos/main/icon.svg',
    },
    versionRange: `>=${node.minVersion}`,
    kind: 'running',
    healthChecks: [node.healthCheckIds.node, node.healthCheckIds.sync],
  }).withInit(
    sdk.setupOnInit(async (effects) => {
      await sdk.action.createTask(
        effects,
        node.packageId,
        nodeConfig,
        'critical',
        {
          when: { once: false, condition: 'input-not-matches' },
          input: {
            kind: 'partial',
            accept: [{ shareRpc: true }],
            set: { shareRpc: true },
          },
          reason: i18n(
            'Solo mining builds every block from your Bitcoin Cash node, so the node has to let other services on this server reach its RPC. Open the node’s Settings, turn on “Share RPC with other packages” and save. Nothing is exposed without a login: this service reads the node’s own cookie file rather than being given a password.',
          ),
        },
      )
    }),
  ),
)
