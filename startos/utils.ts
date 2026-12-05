/* The node's ids, ports and cookie location come from bitcoin-cash-startos,
 * never a local copy: a rename there fails this build instead of the runtime.
 * Same contract as dogeltc-dashboard-startos has with its node packages. */
import * as bch from 'bitcoin-cash-startos/startos/utils'

export const uiPort = 8080

/* The stratum port miners connect to. 4444 because the first release of this
 * package (CKPool) used it, so miners already pointed here keep working. */
export const stratumPort = 4444

/* The stratum's stats API, polled by the dashboard over loopback inside the
 * container. Never bound outward and has no interface. */
export const stratumApiPort = 3334

/* One host for the page AND the stratum: the dashboard's "How to connect"
 * tab builds the pool URL from the address the page was opened on, which is
 * only right if both live on the same host. */
export const hostId = 'main'
export const uiInterfaceId = 'ui'
export const stratumInterfaceId = 'stratum'

export const mountpoint = '/data'

/** The Bitcoin Cash node this package mines against. */
export const node = {
  packageId: 'bitcoin-cash',
  /* The first release with cookie auth, opt-in RPC sharing and the published
   * utils this file imports. Anything older used a fixed RPC password. */
  minVersion: '29.2.0:0',
  rpcHostId: bch.rpcHostId,
  rpcPort: bch.rpcPort,
  volumeId: bch.mainVolumeId,
  rpcCookieSubdir: bch.rpcCookieSubdir,
  rpcCookieFile: bch.rpcCookieFile,
  healthCheckIds: bch.healthCheckIds,
} as const

/** Health check ids this package publishes. */
export const healthCheckIds = {
  stratum: 'stratum',
  dashboard: 'dashboard',
} as const

export const imageId = 'bch-solo'
