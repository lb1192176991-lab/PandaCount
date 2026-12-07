import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import type { Entry } from '../http/api';
import { type GroupSnapshot, OFFLINE_IDB, OfflineStore, compareEntries } from './offline-store';

const entry = (id: string, date: string, createdAt = '2026-12-01T10:00:00Z'): Entry =>
  ({ id, date, createdAt, type: 'expense', description: id, totalCents: 100, deletedAt: null, shares: [] }) as unknown as Entry;

const snapshot = (groupId: string, entries: Entry[], syncedAt = '2026-12-06T12:00:00.000Z'): GroupSnapshot =>
  ({
    groupId,
    syncedAt,
    me: { group: { id: groupId, name: `Gruppo ${groupId}`, currency: 'EUR', isArchived: false }, member: null },
    members: [{ id: 'm1', name: 'Anna', isArchived: false }],
    balances: [{ memberId: 'm1', memberName: 'Anna', balanceCents: 500, isArchived: false }],
    settlements: [],
    audit: [{ id: 2, entityType: 'entry', entityId: 'a' }, { id: 1, entityType: 'member', entityId: 'm1' }],
    entries,
  }) as unknown as GroupSnapshot;

function setup(idb: IDBFactory | null = new IDBFactory()): OfflineStore {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: OFFLINE_IDB, useValue: idb }] });
  return TestBed.inject(OfflineStore);
}

describe('OfflineStore (IndexedDB)', () => {
  it('salva e rilegge i dati di un gruppo; i movimenti tornano nell\'ordine dell\'elenco', async () => {
    const store = setup();
    expect(await store.group('g1')).toBeNull();
    expect(await store.save(snapshot('g1', [entry('a', '2026-11-30'), entry('c', '2026-12-02'), entry('b', '2026-12-02', '2026-12-03T08:00:00Z')]))).toBe(true);

    const saved = await store.group('g1');
    expect(saved?.syncedAt).toBe('2026-12-06T12:00:00.000Z');
    expect(saved?.me.group.name).toBe('Gruppo g1');
    expect(saved?.balances[0].balanceCents).toBe(500);
    expect(saved?.audit.map((a) => a.id)).toEqual([2, 1]);
    expect(saved).not.toHaveProperty('entries');
    // Data più recente prima; a parità di data, creato per ultimo prima.
    expect((await store.entries('g1')).map((e) => e.id)).toEqual(['b', 'c', 'a']);
    expect((await store.entry('g1', 'a'))?.date).toBe('2026-11-30');
    expect(await store.entry('g1', 'inesistente')).toBeNull();
  });

  it('una nuova sincronizzazione sostituisce tutto: i movimenti spariti dal server non restano', async () => {
    const store = setup();
    await store.save(snapshot('g1', [entry('a', '2026-12-01'), entry('b', '2026-12-02')]));
    await store.save(snapshot('g1', [entry('b', '2026-12-02'), entry('c', '2026-12-03')], '2026-12-07T09:00:00.000Z'));
    expect((await store.entries('g1')).map((e) => e.id)).toEqual(['c', 'b']);
    expect((await store.group('g1'))?.syncedAt).toBe('2026-12-07T09:00:00.000Z');
  });

  it('i gruppi sono separati: stesso id di movimento, dati diversi; eliminarne uno non tocca l\'altro', async () => {
    const store = setup();
    await store.save(snapshot('g1', [entry('a', '2026-12-01')]));
    await store.save(snapshot('g2', [entry('a', '2026-10-10'), entry('z', '2026-10-11')]));
    expect((await store.entry('g1', 'a'))?.date).toBe('2026-12-01');
    expect((await store.entry('g2', 'a'))?.date).toBe('2026-10-10');
    expect(await store.entries('g1')).toHaveLength(1);

    await store.clear('g1');
    expect(await store.group('g1')).toBeNull();
    expect(await store.entries('g1')).toEqual([]);
    expect(await store.entry('g1', 'a')).toBeNull();
    expect((await store.group('g2'))?.me.group.name).toBe('Gruppo g2');
    expect(await store.entries('g2')).toHaveLength(2);
  });

  it('prune elimina i gruppi non più sul dispositivo e tiene gli altri', async () => {
    const store = setup();
    await store.save(snapshot('g1', [entry('a', '2026-12-01')]));
    await store.save(snapshot('g2', [entry('b', '2026-12-01')]));
    await store.save(snapshot('g3', [entry('c', '2026-12-01')]));
    await store.prune(['g2']);
    expect(await store.group('g1')).toBeNull();
    expect(await store.entries('g1')).toEqual([]);
    expect(await store.group('g3')).toBeNull();
    expect(await store.entries('g3')).toEqual([]);
    expect(await store.entries('g2')).toHaveLength(1);
  });

  it('i dati restano dopo la riapertura dell\'app (stesso database, nuova istanza)', async () => {
    const idb = new IDBFactory();
    await setup(idb).save(snapshot('g1', [entry('a', '2026-12-01')]));
    const reopened = setup(idb);
    expect((await reopened.group('g1'))?.groupId).toBe('g1');
    expect(await reopened.entries('g1')).toHaveLength(1);
  });

  it('senza IndexedDB non fallisce: nessun dato, nessuna eccezione', async () => {
    const store = setup(null);
    expect(await store.save(snapshot('g1', [entry('a', '2026-12-01')]))).toBe(false);
    expect(await store.group('g1')).toBeNull();
    expect(await store.entries('g1')).toEqual([]);
    expect(await store.entry('g1', 'a')).toBeNull();
    await expect(store.clear('g1')).resolves.toBeUndefined();
    await expect(store.prune([])).resolves.toBeUndefined();
  });
});

describe('compareEntries', () => {
  it('stesso ordine del server: data e creazione decrescenti, poi id', () => {
    const list = [entry('b', '2026-12-01'), entry('a', '2026-12-01'), entry('n', '2026-12-05'), entry('x', '2026-12-01', '2026-12-02T00:00:00Z')];
    expect(list.sort(compareEntries).map((e) => e.id)).toEqual(['n', 'x', 'a', 'b']);
  });
});
