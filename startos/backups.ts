import { sdk } from './sdk'

/* Settings and the dashboard's history (stats.json: hashrate samples, found
 * blocks, best share). Small, and the found-block record is worth keeping. */
export const { createBackup, restoreInit } = sdk.setupBackups(async () =>
  sdk.Backups.ofVolumes('main'),
)
