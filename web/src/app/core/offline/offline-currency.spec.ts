import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import type { AuditEvent, Entry } from '../http/api';
import { describeEvent, entryChanges } from '../audit/audit';
import { formatWithOriginal, hasOriginal } from '../domain/currency';
import { filterEntries } from '../../entries/entry-filter';
import { type GroupSnapshot, OFFLINE_DB_NAME, OFFLINE_IDB, OfflineStore } from './offline-store';

// Concorrenza e valuta estera nei dati salvati sul dispositivo e nello storico: i campi nuovi restano nei
// record, e i record (e gli snapshot) scritti prima che esistessero si leggono come prima.

const nbsp = (s: string) => s.replace(/\u00a0/g, ' ');

const foreign = {
  id: 'nuovo',
  date: '2026-12-02',
  createdAt: '2026-12-02T10:00:00Z',
  type: 'expense',
  description: 'Hotel',
  totalCents: 4613,
  deletedAt: null,
  version: 3,
  originalCurrency: 'USD',
  originalTotalCents: 5000,
  exchangeRate: 0.9225,
  shares: [{ memberId: 'm1', memberName: 'Anna', amountCents: 4613, originalAmountCents: 5000 }],
} as unknown as Entry;

/** Record come lo scriveva l'app prima di questa versione: né version, né campi di valuta. */
const legacy = {
  id: 'vecchio',
  date: '2026-11-30',
  createdAt: '2026-11-30T10:00:00Z',
  type: 'expense',
  description: 'Cena',
  totalCents: 1000,
  deletedAt: null,
  shares: [{ memberId: 'm1', memberName: 'Anna', amountCents: 1000 }],
} as unknown as Entry;

const snapshot = (entries: Entry[]): GroupSnapshot =>
  ({
    groupId: 'g1',
    syncedAt: '2026-12-06T12:00:00.000Z',
    me: { group: { id: 'g1', name: 'Gruppo', currency: 'EUR', isArchived: false }, member: null },
    members: [{ id: 'm1', name: 'Anna', isArchived: false }],
    balances: [],
    settlements: [],
    audit: [],
    entries,
  }) as unknown as GroupSnapshot;

function store(idb: IDBFactory): OfflineStore {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: OFFLINE_IDB, useValue: idb }] });
  return TestBed.inject(OfflineStore);
}

describe('OfflineStore: versione e valuta estera', () => {
  it('i campi nuovi restano nei record salvati', async () => {
    const s = store(new IDBFactory());
    await s.save(snapshot([foreign]));
    const read = await s.entry('g1', 'nuovo');
    expect(read).toEqual(foreign);
    expect(read?.version).toBe(3);
    expect(read?.exchangeRate).toBe(0.9225);
    expect(read?.shares[0].originalAmountCents).toBe(5000);
  });

  it('record scritti dalla versione precedente dell\'app: stesso database, nessuna migrazione, si leggono come prima', async () => {
    // Database creato "dalla versione precedente": stessi store, record senza i campi nuovi.
    const idb = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const open = idb.open(OFFLINE_DB_NAME, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('groups', { keyPath: 'groupId' });
        open.result.createObjectStore('entries', { keyPath: ['groupId', 'id'] }).createIndex('groupId', 'groupId');
      };
      open.onsuccess = () => {
        const group: Partial<GroupSnapshot> = snapshot([]);
        delete group.entries;
        const tx = open.result.transaction(['groups', 'entries'], 'readwrite');
        tx.objectStore('groups').put(group);
        tx.objectStore('entries').put({ groupId: 'g1', id: legacy.id, entry: legacy });
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB'));
      };
      open.onerror = () => reject(open.error ?? new Error('IndexedDB'));
    });

    const s = store(idb);
    const entries = await s.entries('g1');
    expect(entries.map((e) => e.id)).toEqual(['vecchio']);
    const read = entries[0];
    expect(read.version).toBeUndefined();
    expect(hasOriginal(read)).toBe(false);
    expect(nbsp(formatWithOriginal(read, 'EUR'))).toBe('10,00 €');
    expect(filterEntries(entries, { q: 'cena' })).toHaveLength(1);

    // La sincronizzazione successiva li sostituisce con i record completi, vecchi e nuovi insieme.
    await s.save(snapshot([{ ...legacy, version: 1 } as Entry, foreign]));
    expect((await s.entries('g1')).map((e) => [e.id, e.version, e.originalCurrency ?? null])).toEqual([
      ['nuovo', 3, 'USD'],
      ['vecchio', 1, null],
    ]);
  });
});

describe('Storico: campi della valuta estera nel confronto prima/dopo', () => {
  const before = {
    description: 'Hotel',
    type: 'expense',
    date: '2026-12-01',
    totalCents: 5000,
    paidByName: 'Anna',
    category: null,
    shares: [{ memberName: 'Anna', amountCents: 5000 }],
  };

  it('da valuta del gruppo a valuta estera: valuta, importo originale e cambio con le loro etichette', () => {
    const after = {
      ...before,
      version: 2,
      totalCents: 4613,
      originalCurrency: 'USD',
      originalTotalCents: 5000,
      exchangeRate: 0.9225,
      shares: [{ memberName: 'Anna', amountCents: 4613, originalAmountCents: 5000 }],
    };
    const changes = entryChanges(before, after, 'EUR').map((c) => [c.label, nbsp(c.before), nbsp(c.after)]);
    expect(changes).toEqual([
      ['Totale', '50,00 €', '46,13 €'],
      ['Valuta originale', '—', 'USD'],
      ['Importo originale', '—', '50,00 USD'],
      ['Cambio', '—', '0,9225'],
      ['Quote', 'Anna 50,00 €', 'Anna 46,13 €'],
    ]);
  });

  it('cambia solo il cambio: una riga «Cambio» (e i totali che ne derivano)', () => {
    const a = { ...before, totalCents: 4613, originalCurrency: 'USD', originalTotalCents: 5000, exchangeRate: 0.9225 };
    const b = { ...a, totalCents: 4750, exchangeRate: 0.95 };
    expect(entryChanges(a, b, 'EUR').map((c) => [c.label, nbsp(c.before), nbsp(c.after)])).toEqual([
      ['Totale', '46,13 €', '47,50 €'],
      ['Cambio', '0,9225', '0,95'],
    ]);
  });

  it('snapshot vecchi (senza version e senza valuta) contro snapshot nuovi con i campi a null: nessuna differenza finta', () => {
    const after = { ...before, version: 2, originalCurrency: null, originalTotalCents: null, exchangeRate: null };
    expect(entryChanges(before, after, 'EUR')).toEqual([]);
    // La versione non è un campo da mostrare.
    expect(entryChanges({ ...after, version: 2 }, { ...after, version: 3 }, 'EUR')).toEqual([]);
  });

  it('describeEvent di una modifica in valuta estera usa le stesse etichette', () => {
    const ev = {
      id: 7,
      createdAt: '2026-12-06T10:00:00Z',
      actor: 'Anna',
      action: 'updated',
      entityType: 'entry',
      entityId: 'e1',
      before,
      after: { ...before, totalCents: 4613, originalCurrency: 'USD', originalTotalCents: 5000, exchangeRate: 0.9225 },
    } as unknown as AuditEvent;
    expect(describeEvent(ev, 'EUR').changes.map((c) => c.label)).toEqual(['Totale', 'Valuta originale', 'Importo originale', 'Cambio']);
  });
});
