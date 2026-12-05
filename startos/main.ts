import { dependencies } from './dependencies'
import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'
import { sdk } from './sdk'
import {
  healthCheckIds,
  imageId,
  mountpoint,
  node,
  stratumApiPort,
  stratumPort,
  uiPort,
} from './utils'

/* The node's cookie directory, mounted read-only. Only that subdirectory: it
 * holds the cookie and nothing else, so this package can authenticate without
 * any credential being issued to it and without seeing the node's datadir.
 * The node rewrites the cookie on every start; both processes read it per
 * call. */
const cookieMount = '/deps/bitcoin-cash'
const cookiePath = `${cookieMount}/${node.rpcCookieFile}`

export const main = sdk.setupMain(async ({ effects }) => {
  console.info(i18n('Starting Bitcoin Cash solo mining'))

  /* Running AND synced, or this throws rather than start a stratum building
   * work on a chain the node has not finished validating. */
  const deps = await dependencies.check(effects)
  deps.throwIfNotSatisfied()

  const rpc = await sdk.host
    .getBridgeAddress(effects, {
      packageId: node.packageId,
      hostId: node.rpcHostId,
      internalPort: node.rpcPort,
      ssl: false,
    })
    .const()
    .catch(() => null)
  if (!rpc) {
    /* Almost always one thing: the node is not sharing its RPC. The task
     * raised by dependencies.ts asks for it; reaching here means it was
     * dismissed or the setting was turned back off. Name the switch. */
    throw new Error(
      i18n(
        'The Bitcoin Cash node is not sharing its RPC. Open its Settings, turn on “Share RPC with other packages” and save, then start this service.',
      ),
    )
  }
  const [rpcHost, rpcPort] = rpc.split(':')

  const store = await storeJson.read().const(effects)
  const payoutMode = store?.payoutMode ?? 'unset'

  const sub = await sdk.SubContainer.of(
    effects,
    { imageId },
    sdk.Mounts.of()
      .mountVolume({
        volumeId: 'main',
        subpath: null,
        mountpoint,
        readonly: false,
      })
      .mountDependency({
        dependencyId: node.packageId,
        volumeId: node.volumeId,
        subpath: node.rpcCookieSubdir,
        mountpoint: cookieMount,
        readonly: true,
      }),
    imageId,
  )

  return sdk.Daemons.of(effects)
    .addDaemon(healthCheckIds.stratum, {
      subcontainer: sub,
      exec: {
        command: ['node', '/opt/stratum/sha256d-solo.mjs'],
        env: {
          RPC_HOST: rpcHost,
          RPC_PORT: rpcPort,
          RPC_COOKIE: cookiePath,
          STRATUM_PORT: String(stratumPort),
          STRATUM_API_PORT: String(stratumApiPort),
          /* 'unset' is a real state: the stratum serves its stats API so the
           * dashboard can explain itself, and does not bind the miner port. */
          PAYOUT_MODE: payoutMode,
          PAYOUT_ADDRESS: store?.payoutAddress ?? '',
          WORKER_ACCOUNT: store?.workerAccount ?? '',
          COINBASE_TAG: store?.coinbaseTag ?? '/solo/',
          VARDIFF_TARGET: String(store?.vardiffTargetSeconds ?? 15),
        },
      },
      ready: {
        display: i18n('Stratum'),
        gracePeriod: 30_000,
        fn: async () => {
          if (payoutMode === 'unset') {
            return {
              result: 'starting' as const,
              message: i18n('Set a payout destination before mining starts'),
            }
          }
          return sdk.healthCheck.checkPortListening(effects, stratumPort, {
            successMessage: i18n('Accepting miners'),
            errorMessage: i18n('The stratum is starting'),
          })
        },
      },
      requires: [],
    })
    .addDaemon(healthCheckIds.dashboard, {
      subcontainer: sub,
      exec: {
        command: ['/usr/local/bin/bch-dashboard'],
        env: {
          DASH_ADDR: `:${uiPort}`,
          DASH_ASSETS: '/opt/dashboard',
          DASH_DATA: `${mountpoint}/dashboard`,
          DASH_STRATUM: `http://127.0.0.1:${stratumApiPort}`,
          DASH_RPC: `http://${rpc}`,
          DASH_COOKIE: cookiePath,
          DASH_STRATUM_PORT: String(stratumPort),
        },
      },
      ready: {
        display: i18n('Dashboard'),
        gracePeriod: 10_000,
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, uiPort, {
            successMessage: i18n('The dashboard is ready'),
            errorMessage: i18n('The dashboard is starting'),
          }),
      },
      /* Comes up second, and does NOT fail when the stratum is unconfigured:
       * that is exactly when the page needs to say what to do. The stratum
       * daemon is "ready" (starting) in that state, so this still runs. */
      requires: [],
    })
})
