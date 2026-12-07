import type { DeviceGroups, SavedGroup } from './device-groups';

// Chiavi dei nomi protetti rimaste "in attesa": mandate al server senza aver visto la risposta (risposta
// persa, app chiusa a metà). GroupSession carica questo modulo solo quando ce ne sono, prima di aprire il
// gruppo. Tra gli import ci sono solo tipi e la richiesta arriva già pronta da chi chiama: un modulo caricato
// a richiesta dal codice di avvio che ne importa dei valori fa crescere il bundle iniziale di quasi 4 kB.

/**
 * Per ogni chiave in attesa si chiede al server se la riconosce (`check`: una lettura che dichiara il membro
 * con quella chiave in un header, e fallisce con lo stato HTTP se il server la rifiuta). Se sì diventa la
 * chiave del dispositivo, e se non era stato scelto nessun nome si entra con quello: era l'apertura di un
 * link personale. Se il server dice di no (4xx) si scarta: la richiesta di allora non è mai arrivata. Se non
 * si riesce a saperlo (rete, 429, 5xx) resta in attesa per la volta dopo.
 */
export async function reconcilePendingKeys(
  group: SavedGroup,
  devices: DeviceGroups,
  check: (memberId: string, key: string) => Promise<unknown>,
): Promise<void> {
  for (const [memberId, key] of Object.entries(group.pendingKeys ?? {})) {
    let known = true;
    try {
      await check(memberId, key);
    } catch (e) {
      const status = (e as { status?: number }).status ?? 0;
      // Stessa regola di isDefinitive in member-keys.ts, copiata di proposito: importarla da lì porterebbe
      // member-keys (e api) in questo modulo caricato a richiesta. Se cambia una, va cambiata anche l'altra.
      if (status < 400 || status >= 500 || status === 408 || status === 429) continue;
      known = false;
    }
    if (known) {
      devices.setMemberKey(group.groupId, memberId, key);
      if (devices.groups().find((g) => g.groupId === group.groupId)?.memberId === null) {
        devices.update(group.groupId, { memberId, whoChosen: true });
      }
    }
    devices.setMemberKey(group.groupId, memberId, null, 'pendingKeys');
  }
}
