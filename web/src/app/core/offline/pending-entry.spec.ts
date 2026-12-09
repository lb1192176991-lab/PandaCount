import type { Entry } from '../http/api';
import { buildEntryRequest, fillFromRequest } from '../../entries/entry-request';
import type { PendingRequest } from './outbox-store';
import { newPendingId, pendingAsImportRows, pendingBalanceDelta, provisionalEntry } from './pending-entry';
import { savedCategories, savedCurrencies } from './saved-lists';

const members = [
  { id: 'a', name: 'Anna' },
  { id: 'b', name: 'Bruno' },
  { id: 'c', name: 'Carla' },
];

const expense: PendingRequest = {
  type: 'expense',
  description: 'Cena',
  date: '2026-12-01',
  totalCents: 1000,
  paidById: 'a',
  splitMode: 'equal',
  shares: [{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }],
  category: 'Cibo',
};

const foreign: PendingRequest = {
  type: 'expense',
  description: 'Museo',
  date: '2026-12-02',
  totalCents: 3000,
  paidById: 'b',
  splitMode: 'weights',
  shares: [
    { memberId: 'a', weight: 1 },
    { memberId: 'b', weight: 2 },
  ],
  originalCurrency: 'CHF',
  exchangeRate: 1.5,
};

describe('movimenti da inviare: calcolo provvisorio', () => {
  it('divide come il server e usa i nomi salvati per chi non c\'è più', () => {
    const e = provisionalEntry({ id: 'p1', request: expense, names: { a: 'Anna', b: 'Bruno', c: 'Carla (vecchio)' } }, members.slice(0, 2));
    expect(e.totalCents).toBe(1000);
    expect(e.shares.map((s) => [s.memberName, s.amountCents])).toEqual([
      ['Anna', 334],
      ['Bruno', 333],
      ['Carla (vecchio)', 333],
    ]);
    expect(e.originalCurrency).toBeNull();
  });

  it('valuta estera: converte totale e quote nella valuta del gruppo e tiene quelle originali', () => {
    const e = provisionalEntry({ id: 'p2', request: foreign, names: {} }, members);
    expect(e).toMatchObject({ totalCents: 4500, originalCurrency: 'CHF', originalTotalCents: 3000, paidByName: 'Bruno' });
    expect(e.shares.map((s) => [s.memberId, s.amountCents, s.originalAmountCents])).toEqual([
      ['a', 1500, 1000],
      ['b', 3000, 2000],
    ]);
  });

  it('effetto sul proprio saldo: chi paga è in credito, chi partecipa in debito, le entrate al contrario', () => {
    const list = [provisionalEntry({ id: 'p1', request: expense, names: {} }, members), provisionalEntry({ id: 'p2', request: foreign, names: {} }, members)];
    expect(pendingBalanceDelta(list, 'a')).toBe(1000 - 334 - 1500);
    expect(pendingBalanceDelta(list, 'b')).toBe(-333 + 4500 - 3000);
    expect(pendingBalanceDelta(list, null)).toBe(0);
    const income = provisionalEntry({ id: 'p3', request: { ...expense, type: 'income' }, names: {} }, members);
    expect(pendingBalanceDelta([income], 'a')).toBe(-(1000 - 334));
  });

  it('quote esatte che non tornano (il server le rifiuterà): si mostrano come sono state scritte', () => {
    const bad: PendingRequest = { ...expense, splitMode: 'exact', shares: [{ memberId: 'a', amountCents: 1 }] };
    const e = provisionalEntry({ id: 'p4', request: bad, names: {} }, members);
    expect(e.totalCents).toBe(1000);
    expect(e.shares.map((s) => [s.memberId, s.amountCents])).toEqual([['a', 1]]);
  });

  it('esportazione nel formato dell\'import', () => {
    expect(pendingAsImportRows([{ id: 'p2', request: foreign, names: {} }], members)).toEqual([
      {
        date: '2026-12-02',
        type: 'expense',
        description: 'Museo',
        paid_by: 'Bruno',
        total: 45,
        shares: { Anna: 15, Bruno: 30 },
        original_currency: 'CHF',
        original_total: 30,
        exchange_rate: 1.5,
        original_shares: { Anna: 10, Bruno: 20 },
      },
    ]);
  });

  it('il form riaperto su un movimento da inviare produce la stessa richiesta', () => {
    for (const r of [expense, foreign]) {
      const f = fillFromRequest(r, members, 'EUR');
      const again = buildEntryRequest({ ...f, transferTo: f.transferTo || null, members, groupCurrency: 'EUR' }, { keptCategory: r.category ?? null });
      expect(again).toMatchObject({ ...r, category: r.category ?? null });
    }
  });

  it('UUID v4 anche senza crypto.randomUUID', () => {
    const id = newPendingId({ getRandomValues: <T extends ArrayBufferView | null>(a: T) => a });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newPendingId()).not.toBe(newPendingId());
  });
});

describe('suggerimenti del form senza rete', () => {
  const e = (id: string, category: string | null, originalCurrency: string | null, exchangeRate: number | null, updatedAt: string) =>
    ({ id, category, originalCurrency, exchangeRate, updatedAt }) as unknown as Entry;

  it('categorie e valute ricavate dai movimenti salvati', () => {
    const list = [
      e('1', 'Viaggi', 'CHF', 1.1, '2026-12-01T10:00:00Z'),
      e('2', 'Cibo', 'CHF', 1.2, '2026-12-03T10:00:00Z'),
      e('3', 'Cibo', 'USD', 0.9, '2026-12-02T10:00:00Z'),
      e('4', null, null, null, '2026-12-04T10:00:00Z'),
    ];
    expect(savedCategories(list)).toEqual(['Cibo', 'Viaggi']);
    expect(savedCurrencies(list)).toEqual([
      { currency: 'CHF', exchangeRate: 1.2 },
      { currency: 'USD', exchangeRate: 0.9 },
    ]);
  });
});
