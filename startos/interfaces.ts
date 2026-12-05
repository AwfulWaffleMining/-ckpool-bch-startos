import { i18n } from './i18n'
import { sdk } from './sdk'
import {
  hostId,
  stratumInterfaceId,
  stratumPort,
  uiInterfaceId,
  uiPort,
} from './utils'

export const setInterfaces = sdk.setupInterfaces(async ({ effects }) => {
  /* ONE host for both the page and the stratum. The "How to connect" tab
   * builds the pool URL from location.hostname, which is only an address the
   * stratum answers on if they share a host.
   *
   * The stats API is deliberately NOT here: it reports worker names and
   * payout state, and the dashboard reaches it over loopback. */
  const host = sdk.MultiHost.of(effects, hostId)

  const uiOrigin = await host.bindPort(uiPort, { protocol: 'http' })
  const ui = sdk.createInterface(effects, {
    name: i18n('Mining Dashboard'),
    id: uiInterfaceId,
    description: i18n(
      'Hashrate, workers, blocks found, how close your shares come, and the settings for your miners',
    ),
    type: 'ui',
    masked: false,
    schemeOverride: null,
    username: null,
    path: '',
    query: {},
  })

  /* Bound AND exported: a port the stratum listens on inside the container
   * is not a port miners can reach. External port pinned to the internal one
   * so the address in the dashboard, the docs and a miner's config agree. */
  const stratumOrigin = await host.bindPort(stratumPort, {
    protocol: null,
    addSsl: null,
    preferredExternalPort: stratumPort,
    secure: { ssl: false },
  })
  const stratum = sdk.createInterface(effects, {
    name: i18n('Stratum'),
    id: stratumInterfaceId,
    description: i18n('Point your SHA-256 miners here.'),
    type: 'api',
    masked: false,
    schemeOverride: { ssl: null, noSsl: 'stratum+tcp' },
    username: null,
    path: '',
    query: {},
  })

  return [await uiOrigin.export([ui]), await stratumOrigin.export([stratum])]
})
