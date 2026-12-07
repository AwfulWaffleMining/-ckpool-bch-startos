import { VersionInfo } from '@start9labs/start-sdk'

/* 2.0.0:1 — dashboard fix only; nothing stored changes, so both directions
 * are no-ops. The 1.0.0 (CKPool) migration stays on v2.0.0.0.ts so it does
 * not run again on an update from 2.0.0:0. */
export const current = VersionInfo.of({
  version: '2.0.0:1',
  releaseNotes: {
    en_US:
      'The dashboard no longer flashes “Node unreachable” when a single check of the node fails; it waits until the node has been unreachable for over a minute, and shows the last error when it does.',
    es_ES:
      'El panel ya no muestra de forma intermitente «Nodo inaccesible» cuando falla una sola comprobación del nodo; espera a que el nodo lleve más de un minuto inaccesible y, entonces, muestra el último error.',
    de_DE:
      'Das Dashboard blendet „Node nicht erreichbar“ nicht mehr kurz ein, wenn eine einzelne Abfrage des Nodes fehlschlägt; es wartet, bis der Node länger als eine Minute nicht erreichbar ist, und zeigt dann den letzten Fehler.',
    pl_PL:
      'Panel nie pokazuje już przelotnie „Węzeł nieosiągalny”, gdy nie powiedzie się pojedyncze sprawdzenie węzła; czeka, aż węzeł będzie nieosiągalny dłużej niż minutę, i wtedy pokazuje ostatni błąd.',
    fr_FR:
      'Le tableau de bord n’affiche plus brièvement « Nœud injoignable » quand une seule vérification du nœud échoue ; il attend que le nœud soit injoignable depuis plus d’une minute, puis affiche la dernière erreur.',
  },
  migrations: {
    up: async () => {},
    down: async () => {},
  },
})
