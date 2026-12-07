import type { Entry, EntryType } from '../core/http/api';

/** Filtri dell'elenco dei movimenti (gli stessi parametri di GET /api/entries). */
export interface EntryFilters {
  q?: string;
  memberId?: string;
  type?: EntryType;
  from?: string;
  to?: string;
  includeDeleted?: boolean;
}

/**
 * Ricerca e filtri applicati sul dispositivo quando manca la rete, con le stesse regole del server
 * (EntryService.Filtered): testo in descrizione o categoria senza distinguere maiuscole, membro come
 * pagante o partecipante, date comprese, eliminati solo su richiesta. L'ordine di `entries` non cambia.
 */
export function filterEntries(entries: readonly Entry[], f: EntryFilters): Entry[] {
  const q = f.q?.trim().toLocaleLowerCase('it') ?? '';
  return entries.filter((e) => {
    if (!f.includeDeleted && e.deletedAt) return false;
    if (f.from && e.date < f.from) return false;
    if (f.to && e.date > f.to) return false;
    if (f.type && e.type !== f.type) return false;
    if (f.memberId && e.paidById !== f.memberId && !e.shares.some((s) => s.memberId === f.memberId)) return false;
    if (q && !e.description.toLocaleLowerCase('it').includes(q) && !(e.category ?? '').toLocaleLowerCase('it').includes(q)) return false;
    return true;
  });
}
