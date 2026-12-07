import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
import { bchAddressProblem } from '../cashaddr'
import { storeJson } from '../fileModels/store.json'
import { sdk } from '../sdk'

/* 2.0.0:0 — a rebuild, not an upgrade of CKPool.
 *
 * Same package id (ckpool-bch), so an installed copy updates in place and
 * miners pointed at port 4444 keep working. The left side is above the first
 * release's 1.0.0 so the update is offered; this repository's stratum is the
 * thing being packaged now (stratum/package.json).
 */
export const v2_0_0_0 = VersionInfo.of({
  version: '2.0.0:0',
  releaseNotes: {
    en_US:
      'Rebuilt from scratch as a no-fee solo stratum with a new dashboard. Requires Bitcoin Cash Node 29.2.0:0 or later with Share RPC turned on; no fixed RPC password any more. Your payout address carries over if it is valid; otherwise run the Payout action. Stratum stays on port 4444; the dashboard and stratum now share one address.',
    es_ES:
      'Reconstruido desde cero como stratum en solitario sin comisión, con un panel nuevo. Requiere Bitcoin Cash Node 29.2.0:0 o posterior con Compartir RPC activado; ya no hay contraseña RPC fija. Su dirección de pago se conserva si es válida; si no, ejecute la acción Pago. El stratum sigue en el puerto 4444; panel y stratum comparten ahora una dirección.',
    de_DE:
      'Von Grund auf neu gebaut als gebührenfreier Solo-Stratum mit neuem Dashboard. Erfordert Bitcoin Cash Node 29.2.0:0 oder neuer mit aktiviertem RPC teilen; kein festes RPC-Passwort mehr. Ihre Auszahlungsadresse wird übernommen, wenn sie gültig ist; sonst führen Sie die Aktion Auszahlung aus. Der Stratum bleibt auf Port 4444; Dashboard und Stratum teilen sich jetzt eine Adresse.',
    pl_PL:
      'Przebudowany od zera jako stratum solo bez prowizji, z nowym panelem. Wymaga Bitcoin Cash Node 29.2.0:0 lub nowszego z włączonym Udostępnij RPC; nie ma już stałego hasła RPC. Adres wypłat zostaje przeniesiony, jeśli jest poprawny; w przeciwnym razie uruchom akcję Wypłata. Stratum zostaje na porcie 4444; panel i stratum mają teraz jeden adres.',
    fr_FR:
      'Reconstruit de zéro comme stratum solo sans frais, avec un nouveau tableau de bord. Nécessite Bitcoin Cash Node 29.2.0:0 ou plus récent avec Partager le RPC activé ; plus de mot de passe RPC fixe. Votre adresse de paiement est conservée si elle est valide ; sinon lancez l’action Paiement. Le stratum reste sur le port 4444 ; tableau de bord et stratum partagent désormais une adresse.',
  },
  migrations: {
    /* From 1.0.0:0, the CKPool release.
     *
     * Its settings lived in /ckpool-config.json on the same volume. The
     * payout address carries over only if it decodes as a Bitcoin Cash
     * mainnet address; anything else leaves payout 'unset', so the critical
     * Payout task asks for one instead of mining to a guess. Its coinbase tag
     * carries over if it fits. Difficulty settings do not: vardiff replaces
     * them.
     *
     * Outside the volume: the old 'stratum' (4444) and 'ui' (8080) hosts are
     * retired, so the new shared host can take 4444 as its external port, and
     * the old start-up task (replay id 'configure-payout') is cleared. The
     * old task on the node's config action shares the default replay id
     * 'bitcoin-cash:config' with the new one, which replaces it. */
    up: async ({ effects }) => {
      const old = await sdk.volumes.main
        .readFile('/ckpool-config.json')
        .then((b) => JSON.parse(b.toString()) as Record<string, unknown>)
        .catch(() => null)
      if (old) {
        const addr =
          typeof old.BCH_PAYOUT_ADDRESS === 'string'
            ? old.BCH_PAYOUT_ADDRESS.trim()
            : ''
        const tag = typeof old.POOL_SIG === 'string' ? old.POOL_SIG : '/solo/'
        const valid = addr !== '' && bchAddressProblem(addr) === null
        await storeJson.merge(effects, {
          payoutMode: valid ? 'address' : 'unset',
          payoutAddress: valid ? addr : '',
          coinbaseTag: /^[ -~]{0,40}$/.test(tag) ? tag : '/solo/',
        })
      }
      await sdk.MultiHost.of(effects, 'stratum').retirePort(4444)
      await sdk.MultiHost.of(effects, 'ui').retirePort(8080)
      await sdk.action.clearTask(effects, 'configure-payout')
    },
    down: IMPOSSIBLE,
  },
})
