import type { Entry, Schemas } from '../http/api';

// Gli elenchi che il form del movimento chiede al server (categorie, valute già usate), ricavati dai movimenti
// salvati sul dispositivo: senza rete il form propone gli stessi suggerimenti.

/** Categorie già usate (come GET /api/entries/categories): senza doppioni, in ordine alfabetico. */
export function savedCategories(entries: readonly Entry[]): string[] {
  const set = new Set<string>();
  for (const e of entries) if (e.category) set.add(e.category);
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Valute originali già usate (come GET /api/entries/currencies): per ognuna il cambio del movimento modificato
 * più di recente, la più recente per prima. Anche i movimenti eliminati, come sul server.
 */
export function savedCurrencies(entries: readonly Entry[]): Schemas['EntryCurrencyDto'][] {
  const latest = new Map<string, Entry>();
  for (const e of entries) {
    if (!e.originalCurrency || typeof e.exchangeRate !== 'number') continue;
    const seen = latest.get(e.originalCurrency);
    if (!seen || e.updatedAt > seen.updatedAt || (e.updatedAt === seen.updatedAt && e.id > seen.id)) latest.set(e.originalCurrency, e);
  }
  return [...latest.values()]
    .sort((a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1))
    .map((e) => ({ currency: e.originalCurrency!, exchangeRate: e.exchangeRate! }));
}
