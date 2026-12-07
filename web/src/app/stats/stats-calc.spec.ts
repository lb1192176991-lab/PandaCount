import type { Entry, Member } from '../core/http/api';
import { averageCents, barPercent, computeStats, fillMonths, formatMonthShort, lastDayOfMonth, periodRange, sharePercent } from './stats-calc';

const member = (id: string, name: string, isArchived = false): Member => ({ id, name, isArchived, createdAt: '2026-01-01T00:00:00Z', isProtected: false });

function entry(
  id: string,
  date: string,
  type: Entry['type'],
  paidById: string,
  totalCents: number,
  shares: Record<string, number>,
  extra: Partial<Entry> = {},
): Entry {
  return {
    id,
    date,
    type,
    description: `Movimento ${id}`,
    category: null,
    paidById,
    paidByName: paidById.toUpperCase(),
    totalCents,
    shares: Object.entries(shares).map(([memberId, amountCents]) => ({ memberId, memberName: memberId.toUpperCase(), amountCents })),
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    deletedAt: null,
    version: 1,
    ...extra,
  } as Entry;
}

const ALL = { from: null, to: null };

describe('periodo delle statistiche', () => {
  it('tutto, anno, mese e intervallo', () => {
    expect(periodRange('all', '2026-12-06')).toEqual({ from: null, to: null });
    expect(periodRange('year', '2026-12-06')).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(periodRange('month', '2026-12-06')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(periodRange('month', '2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(periodRange('month', '2028-02-10')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(periodRange('month', '2026-04-30')).toEqual({ from: '2026-04-01', to: '2026-04-30' });
    expect(periodRange('range', '2026-12-06', '2026-03-01', '2026-03-15')).toEqual({ from: '2026-03-01', to: '2026-03-15' });
    // Date vuote o incomplete non limitano.
    expect(periodRange('range', '2026-12-06', '', '2026-03-15')).toEqual({ from: null, to: '2026-03-15' });
    expect(periodRange('range', '2026-12-06', '2026-3-1', '')).toEqual({ from: null, to: null });
  });

  it('ultimo giorno del mese', () => {
    expect([1, 2, 4, 12].map((m) => lastDayOfMonth(2026, m))).toEqual([31, 28, 30, 31]);
    expect(lastDayOfMonth(2000, 2)).toBe(29);
    expect(lastDayOfMonth(2100, 2)).toBe(28);
  });
});

describe('misure dei grafici', () => {
  it('le barre sono percentuali intere del massimo e una barra non nulla si vede sempre', () => {
    expect(barPercent(50, 100)).toBe(50);
    expect(barPercent(100, 100)).toBe(100);
    expect(barPercent(1, 100_000)).toBe(2);
    expect(barPercent(0, 100)).toBe(0);
    expect(barPercent(10, 0)).toBe(0);
    expect(barPercent(200, 100)).toBe(100);
  });

  it('quota sul totale e media arrotondata come il server', () => {
    expect(sharePercent(4613, 9114)).toBe(51);
    expect(sharePercent(5, 0)).toBe(0);
    expect(averageCents(9114, 4)).toBe(2279); // 22,785 → 22,79
    expect(averageCents(1, 2)).toBe(1);
    expect(averageCents(1000, 3)).toBe(333);
    expect(averageCents(2000, 3)).toBe(667);
    expect(averageCents(1000, 0)).toBe(0);
    // Importi grandi: nessuna virgola mobile.
    expect(averageCents(100_000_000_000 * 3 + 1, 3)).toBe(100_000_000_000);
  });

  it('i mesi senza movimenti diventano colonne a zero, anche a cavallo d’anno', () => {
    const m = (month: string, expensesCents: number) => ({ month, expensesCents, expenseCount: 1, incomeCents: 0, incomeCount: 0 });
    expect(fillMonths([])).toEqual([]);
    expect(fillMonths([m('2026-05', 10)]).map((x) => x.month)).toEqual(['2026-05']);
    const filled = fillMonths([m('2026-11', 10), m('2027-02', 30)]);
    expect(filled.map((x) => [x.month, x.expensesCents])).toEqual([
      ['2026-11', 10],
      ['2026-12', 0],
      ['2027-01', 0],
      ['2027-02', 30],
    ]);
    expect(filled[1]).toEqual({ month: '2026-12', expensesCents: 0, expenseCount: 0, incomeCents: 0, incomeCount: 0 });
  });

  it('etichetta breve del mese', () => {
    expect(formatMonthShort('2026-12')).toBe('dic 26');
    expect(formatMonthShort('boh')).toBe('boh');
  });
});

describe('statistiche dai movimenti salvati (offline)', () => {
  const members = [member('anna', 'Anna'), member('bruno', 'bruno'), member('carla', 'Carla', true)];
  // Gli stessi dati dei test del server (StatsTests): il risultato deve essere lo stesso.
  const entries = [
    entry('1', '2026-10-05', 'expense', 'anna', 3000, { anna: 1000, bruno: 1000, carla: 1000 }, { category: 'Cibo' }),
    entry('2', '2026-11-10', 'expense', 'bruno', 1001, { anna: 501, bruno: 500 }, { category: 'Cibo' }),
    entry('3', '2026-11-30', 'expense', 'anna', 500, { anna: 500 }, { category: '' }),
    entry('4', '2026-12-01', 'income', 'carla', 2000, { anna: 2000 }, { category: 'Cibo' }),
    entry('5', '2026-12-02', 'transfer', 'bruno', 700, { anna: 700 }),
    entry('6', '2026-12-03', 'expense', 'carla', 999, { carla: 999 }, { category: 'Svago', deletedAt: '2026-12-03T10:00:00Z' }),
    entry('7', '2026-12-04', 'expense', 'anna', 4613, { anna: 2307, bruno: 2306 }, {
      category: 'Viaggi',
      description: 'Taxi a New York',
      originalCurrency: 'USD',
      originalTotalCents: 5000,
      exchangeRate: 0.9225,
    }),
  ];

  it('spese totali, entrate a parte, rimborsi ed eliminati esclusi', () => {
    const s = computeStats(entries, members, 'EUR', ALL);
    expect(s.currency).toBe('EUR');
    expect([s.expensesCents, s.expenseCount]).toEqual([9114, 4]);
    expect([s.incomeCents, s.incomeCount]).toEqual([2000, 1]);
    expect([s.transferCount, s.entryCount]).toEqual([1, 6]);
    expect(s.averageExpenseCents).toBe(2279);
    expect(s.largestExpense).toEqual({
      id: '7',
      date: '2026-12-04',
      description: 'Taxi a New York',
      category: 'Viaggi',
      paidByName: 'ANNA',
      totalCents: 4613,
    });
  });

  it('categorie per importo, con la categoria vuota come "senza categoria"', () => {
    expect(computeStats(entries, members, 'EUR', ALL).categories).toEqual([
      { category: 'Viaggi', expensesCents: 4613, expenseCount: 1 },
      { category: 'Cibo', expensesCents: 4001, expenseCount: 2 },
      { category: null, expensesCents: 500, expenseCount: 1 },
    ]);
  });

  it('mesi in ordine di tempo, con le entrate', () => {
    expect(computeStats(entries, members, 'EUR', ALL).months).toEqual([
      { month: '2026-10', expensesCents: 3000, expenseCount: 1, incomeCents: 0, incomeCount: 0 },
      { month: '2026-11', expensesCents: 1501, expenseCount: 2, incomeCents: 0, incomeCount: 0 },
      { month: '2026-12', expensesCents: 4613, expenseCount: 1, incomeCents: 2000, incomeCount: 1 },
    ]);
  });

  it('membri: pagato e parte, in ordine di nome senza distinguere le maiuscole, archiviati segnati', () => {
    const s = computeStats(entries, members, 'EUR', ALL);
    expect(s.members).toEqual([
      { memberId: 'anna', memberName: 'Anna', isArchived: false, paidCents: 8113, shareCents: 4308 },
      { memberId: 'bruno', memberName: 'bruno', isArchived: false, paidCents: 1001, shareCents: 3806 },
      { memberId: 'carla', memberName: 'Carla', isArchived: true, paidCents: 0, shareCents: 1000 },
    ]);
    expect(s.members.reduce((t, m) => t + m.paidCents, 0)).toBe(s.expensesCents);
    expect(s.members.reduce((t, m) => t + m.shareCents, 0)).toBe(s.expensesCents);
  });

  it('un membro che non è più nell’elenco tiene il nome scritto nel movimento', () => {
    const s = computeStats(entries, [], 'EUR', ALL);
    expect(s.members.map((m) => m.memberName)).toEqual(['ANNA', 'BRUNO', 'CARLA']);
  });

  it('totale per valuta originale', () => {
    const more = [
      ...entries,
      entry('8', '2026-12-05', 'expense', 'bruno', 900, { bruno: 900 }, { originalCurrency: 'USD', originalTotalCents: 1000, exchangeRate: 0.9 }),
      entry('9', '2026-12-05', 'expense', 'bruno', 610, { bruno: 610 }, { originalCurrency: 'JPY', originalTotalCents: 100000, exchangeRate: 0.0061 }),
      entry('10', '2026-12-05', 'income', 'bruno', 630, { anna: 630 }, { originalCurrency: 'USD', originalTotalCents: 700, exchangeRate: 0.9 }),
    ];
    expect(computeStats(more, members, 'EUR', ALL).originalCurrencies).toEqual([
      { currency: 'USD', originalTotalCents: 6000, expensesCents: 5513, expenseCount: 2 },
      { currency: 'JPY', originalTotalCents: 100000, expensesCents: 610, expenseCount: 1 },
    ]);
  });

  it('periodo con gli estremi compresi', () => {
    const s = computeStats(entries, members, 'EUR', { from: '2026-11-10', to: '2026-11-30' });
    expect([s.from, s.to]).toEqual(['2026-11-10', '2026-11-30']);
    expect([s.expensesCents, s.expenseCount, s.entryCount, s.averageExpenseCents]).toEqual([1501, 2, 2, 751]);
    expect(s.members.map((m) => m.memberId)).toEqual(['anna', 'bruno']);
    expect(computeStats(entries, members, 'EUR', { from: '2026-11-11', to: null }).expenseCount).toBe(2);
    expect(computeStats(entries, members, 'EUR', { from: null, to: '2026-10-31' }).expensesCents).toBe(3000);
  });

  it('nessun movimento: tutto a zero', () => {
    expect(computeStats([], members, 'CHF', ALL)).toEqual({
      currency: 'CHF',
      from: null,
      to: null,
      expensesCents: 0,
      expenseCount: 0,
      incomeCents: 0,
      incomeCount: 0,
      transferCount: 0,
      entryCount: 0,
      averageExpenseCents: 0,
      largestExpense: null,
      categories: [],
      months: [],
      members: [],
      originalCurrencies: [],
    });
  });
});
