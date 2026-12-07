import type { Entry } from '../core/http/api';
import { filterEntries } from './entry-filter';

const e = (id: string, patch: Partial<Entry>): Entry =>
  ({ id, date: '2026-12-01', type: 'expense', description: id, category: null, paidById: 'anna', deletedAt: null, shares: [], ...patch }) as unknown as Entry;

const entries = [
  e('1', { description: 'Cena al Rifugio', category: 'Cibo', date: '2026-12-05', shares: [{ memberId: 'bruno' }] as Entry['shares'] }),
  e('2', { description: 'Benzina', category: 'Viaggio', date: '2026-11-20', paidById: 'bruno' }),
  e('3', { description: 'Rimborso', type: 'transfer', date: '2026-11-25', paidById: 'carla', shares: [{ memberId: 'anna' }] as Entry['shares'] }),
  e('4', { description: 'Skipass', date: '2026-12-01', deletedAt: '2026-12-02T10:00:00Z' }),
];
const ids = (list: Entry[]) => list.map((x) => x.id);

describe('filterEntries (ricerca e filtri sul dispositivo, senza rete)', () => {
  it('senza filtri nasconde solo gli eliminati e non cambia l\'ordine', () => {
    expect(ids(filterEntries(entries, {}))).toEqual(['1', '2', '3']);
    expect(ids(filterEntries(entries, { includeDeleted: true }))).toEqual(['1', '2', '3', '4']);
  });

  it('cerca nella descrizione e nella categoria, senza distinguere maiuscole e spazi ai lati', () => {
    expect(ids(filterEntries(entries, { q: '  rifugio ' }))).toEqual(['1']);
    expect(ids(filterEntries(entries, { q: 'VIAGGIO' }))).toEqual(['2']);
    expect(ids(filterEntries(entries, { q: 'zzz' }))).toEqual([]);
  });

  it('membro: chi ha pagato o chi partecipa', () => {
    expect(ids(filterEntries(entries, { memberId: 'bruno' }))).toEqual(['1', '2']);
    expect(ids(filterEntries(entries, { memberId: 'anna' }))).toEqual(['1', '3']);
  });

  it('tipo e intervallo di date (estremi compresi), anche insieme', () => {
    expect(ids(filterEntries(entries, { type: 'transfer' }))).toEqual(['3']);
    expect(ids(filterEntries(entries, { from: '2026-11-25', to: '2026-12-05' }))).toEqual(['1', '3']);
    expect(ids(filterEntries(entries, { from: '2026-11-26' }))).toEqual(['1']);
    expect(ids(filterEntries(entries, { to: '2026-11-20' }))).toEqual(['2']);
    expect(ids(filterEntries(entries, { type: 'expense', memberId: 'anna', includeDeleted: true, from: '2026-12-01' }))).toEqual(['1', '4']);
  });
});
