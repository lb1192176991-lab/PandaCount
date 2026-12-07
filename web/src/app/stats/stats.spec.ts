import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { GroupApi } from '../core/http/api';
import { today } from '../core/domain/format';
import { OfflineStore } from '../core/offline/offline-store';
import { GroupSession } from '../core/group/session';
import type { Stats } from './stats-calc';
import { StatsPage } from './stats';

interface Result {
  data?: unknown;
  error?: unknown;
  response: Response;
}
interface Call {
  query: Record<string, string>;
  resolve: (r: Result) => void;
  reject: (e: unknown) => void;
}

const ok = (data: unknown): Result => ({ data, response: new Response(null, { status: 200 }) });

function stats(over: Partial<Stats> = {}): Stats {
  return {
    currency: 'EUR',
    from: null,
    to: null,
    expensesCents: 9114,
    expenseCount: 4,
    incomeCents: 2000,
    incomeCount: 1,
    transferCount: 1,
    entryCount: 6,
    averageExpenseCents: 2279,
    largestExpense: { id: 'e7', date: '2026-12-04', description: 'Taxi a New York', category: 'Viaggi', paidByName: 'Anna', totalCents: 4613 },
    categories: [
      { category: 'Viaggi', expensesCents: 4613, expenseCount: 1 },
      { category: 'Cibo', expensesCents: 4001, expenseCount: 2 },
      { category: null, expensesCents: 500, expenseCount: 1 },
    ],
    months: [
      { month: '2026-10', expensesCents: 3000, expenseCount: 1, incomeCents: 0, incomeCount: 0 },
      { month: '2026-12', expensesCents: 4613, expenseCount: 1, incomeCents: 2000, incomeCount: 1 },
    ],
    members: [
      { memberId: 'a', memberName: 'Anna', isArchived: false, paidCents: 8113, shareCents: 4308 },
      { memberId: 'b', memberName: 'Bruno', isArchived: true, paidCents: 1001, shareCents: 4806 },
    ],
    originalCurrencies: [{ currency: 'USD', originalTotalCents: 5000, expensesCents: 4613, expenseCount: 1 }],
    ...over,
  };
}

function setup(saved: { group: unknown; entries: unknown[] } | null = null) {
  const calls: Call[] = [];
  const api = {
    client: {
      GET: (_path: string, opts: { params: { query: Record<string, string> } }) =>
        new Promise<Result>((resolve, reject) => calls.push({ query: opts.params.query, resolve, reject })),
    },
  };
  const session = { group: signal({ groupId: 'g1' }), version: signal(0), memberId: signal<string | null>('a') };
  const store = { group: () => Promise.resolve(saved?.group ?? null), entries: () => Promise.resolve(saved?.entries ?? []) };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: GroupApi, useValue: api },
      { provide: GroupSession, useValue: session },
      { provide: OfflineStore, useValue: store },
    ],
  });
  const fixture = TestBed.createComponent(StatsPage);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const text = (testId: string) => (el.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const settle = async () => {
    // Le risposte finte sono Promise fuori da Angular: si aspetta un giro di eventi, poi si ridisegna.
    await new Promise((r) => setTimeout(r));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const choose = (label: string) => {
    const button = [...el.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.trim() === label);
    button!.click();
    fixture.detectChanges();
  };
  return { fixture, el, calls, session, text, settle, choose };
}

describe('StatsPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('mostra i numeri come testo, non solo come barre', async () => {
    const { el, calls, text, settle } = setup();
    expect(calls.map((c) => c.query)).toEqual([{}]);
    calls[0].resolve(ok(stats()));
    await settle();

    expect(text('stats-total')).toBe('91,14 €');
    expect(text('stats-count')).toBe('4');
    expect(text('stats-average')).toBe('22,79 €');
    expect(text('stats-income')).toBe('20,00 €');
    expect(text('stats-largest')).toContain('Taxi a New York');
    expect(text('stats-largest')).toContain('46,13 €');
    expect(text('stats-currencies')).toContain('50,00 USD');
    expect(text('stats-categories')).toContain('Viaggi46,13 €51% · 1 spesa');
    expect(text('stats-categories')).toContain('Senza categoria5,00 €');
    expect(text('stats-members')).toContain('Ha pagato81,13 €');
    expect(text('stats-members')).toContain('La sua parte48,06 €');
    expect(text('stats-members')).toContain('archiviato');
    // Tabella dei mesi: i più recenti per primi, con le entrate.
    const rows = [...el.querySelectorAll('[data-testid="stats-months"] tbody tr')].map((r) => (r.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(rows).toEqual(['Dicembre 202646,13 €20,00 €', 'Ottobre 202630,00 €0,00 €']);
    // Il grafico riempie il mese mancante (novembre) ed è nascosto ai lettori di schermo: i numeri sono nella tabella.
    const chart = el.querySelector('[data-testid="stats-month-chart"]')!;
    expect(chart.getAttribute('aria-hidden')).toBe('true');
    expect(chart.querySelectorAll('.statistics__column').length).toBe(3);
    // Barre senza attributo style scritto nel template: le misure passano da element.style.
    const bars = [...el.querySelectorAll<HTMLElement>('[data-testid="stats-categories"] .statistics__bar')].map((b) => b.style.width);
    expect(bars).toEqual(['100%', '87%', '11%']);
  });

  it('il periodo scelto diventa from/to della richiesta', async () => {
    const { calls, choose, settle, text, el } = setup();
    calls[0].resolve(ok(stats()));
    await settle();
    const year = today().slice(0, 4);

    choose("Quest'anno");
    await settle();
    expect(calls[1].query).toEqual({ from: `${year}-01-01`, to: `${year}-12-31` });
    calls[1].resolve(ok(stats()));

    choose('Questo mese');
    await settle();
    expect(calls[2].query['from']).toBe(`${today().slice(0, 7)}-01`);
    calls[2].resolve(ok(stats()));

    choose('Intervallo');
    await settle();
    expect(calls[3].query).toEqual({});
    calls[3].resolve(ok(stats()));
    const [from, to] = [...el.querySelectorAll<HTMLInputElement>('input[type="date"]')];
    from.value = '2026-11-10';
    from.dispatchEvent(new Event('change'));
    to.value = '2026-11-30';
    to.dispatchEvent(new Event('change'));
    await settle();
    expect(calls[calls.length - 1].query).toEqual({ from: '2026-11-10', to: '2026-11-30' });
    expect(text('stats-period')).toBe('Dal 10 nov 2026 al 30 nov 2026.');
  });

  it('una risposta superata non sovrascrive quella del periodo scelto dopo', async () => {
    const { calls, choose, settle, text } = setup();
    choose("Quest'anno");
    await settle();
    expect(calls.length).toBe(2);
    calls[1].resolve(ok(stats({ expensesCents: 500 })));
    await settle();
    calls[0].resolve(ok(stats({ expensesCents: 9114 })));
    await settle();
    expect(text('stats-total')).toBe('5,00 €');
  });

  it('periodo senza movimenti', async () => {
    const { calls, settle, text, el } = setup();
    calls[0].resolve(
      ok(stats({ expensesCents: 0, expenseCount: 0, incomeCents: 0, incomeCount: 0, transferCount: 0, entryCount: 0, averageExpenseCents: 0, largestExpense: null, categories: [], months: [], members: [], originalCurrencies: [] })),
    );
    await settle();
    expect(text('stats-total')).toBe('0,00 €');
    expect(text('stats-empty')).toBe('Nessun movimento in questo periodo.');
    expect(el.querySelector('[data-testid="stats-categories"]')).toBeNull();
  });

  it('senza rete calcola dai movimenti salvati sul dispositivo', async () => {
    const entry = {
      id: 'e1',
      date: '2026-12-01',
      type: 'expense',
      description: 'Cena',
      category: 'Cibo',
      paidById: 'a',
      paidByName: 'Anna',
      totalCents: 3000,
      shares: [
        { memberId: 'a', memberName: 'Anna', amountCents: 1500 },
        { memberId: 'b', memberName: 'Bruno', amountCents: 1500 },
      ],
      deletedAt: null,
    };
    const group = { me: { group: { currency: 'EUR' } }, members: [{ id: 'a', name: 'Anna', isArchived: false }] };
    const { calls, settle, text } = setup({ group, entries: [entry, { ...entry, id: 'e2', totalCents: 700, deletedAt: '2026-12-02T00:00:00Z' }] });
    calls[0].reject(new TypeError('Failed to fetch'));
    await settle();
    await settle();
    expect(text('stats-offline')).toContain('salvati su questo dispositivo');
    expect(text('stats-total')).toBe('30,00 €');
    expect(text('stats-members')).toContain('Ha pagato30,00 €');
  });

  it('senza rete e senza dati salvati dice che serve la rete; un errore del server mostra il suo messaggio', async () => {
    const first = setup();
    first.calls[0].reject(new TypeError('Failed to fetch'));
    await first.settle();
    await first.settle();
    expect(first.el.querySelector('[role="alert"]')?.textContent).toContain('serve la rete');
    expect(first.el.querySelector('[data-testid="stats-total"]')).toBeNull();

    TestBed.resetTestingModule();
    const second = setup();
    second.calls[0].resolve({ error: { detail: 'Qualcosa è andato storto.' }, response: new Response(null, { status: 500 }) });
    await second.settle();
    expect(second.el.querySelector('[role="alert"]')?.textContent).toContain('Qualcosa è andato storto.');
  });
});
