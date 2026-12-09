import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { type Entry, GroupApi } from '../core/http/api';
import { GroupSession } from '../core/group/session';
import { Confirm, Toasts } from '../core/ui/ui';
import { EntryDetailPage } from './entry-detail';
import { EntryListPage } from './entry-list';

// Dettaglio ed elenco: importo originale accanto al convertito, eliminazione con expectedVersion.

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'b0000000-0000-4000-8000-000000000002';

const base = {
  id: 'e1',
  date: '2026-12-01',
  type: 'expense',
  description: 'Hotel',
  category: null,
  paidById: A,
  paidByName: 'Anna',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  deletedAt: null,
};
const foreign = {
  ...base,
  totalCents: 4613,
  version: 3,
  originalCurrency: 'USD',
  originalTotalCents: 5000,
  exchangeRate: 0.9225,
  shares: [
    { memberId: A, memberName: 'Anna', amountCents: 2307, originalAmountCents: 2500 },
    { memberId: B, memberName: 'Bruno', amountCents: 2306, originalAmountCents: 2500 },
  ],
} as Entry;
/** Come i movimenti salvati sul dispositivo prima di questa versione: senza version e senza campi di valuta. */
const old = {
  ...base,
  totalCents: 1000,
  shares: [
    { memberId: A, memberName: 'Anna', amountCents: 500 },
    { memberId: B, memberName: 'Bruno', amountCents: 500 },
  ],
} as unknown as Entry;

interface Reply {
  data?: unknown;
  error?: unknown;
  response: Response;
}
const ok = (data: unknown): Reply => ({ data, response: new Response(null, { status: 200 }) });
const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();
    await fixture.whenStable();
  }
}

async function detail(entry: Entry, deleteReply: () => Reply = () => ({ response: new Response(null, { status: 204 }) })) {
  TestBed.resetTestingModule();
  const server = { entry };
  const deletes: { path: { id: string }; query?: { expectedVersion?: number } }[] = [];
  let gets = 0;
  const api = {
    client: {
      GET: (path: string) => {
        if (!path.endsWith('history')) gets++;
        return Promise.resolve(ok(path.endsWith('history') ? [] : server.entry));
      },
      DELETE: (_path: string, init: { params: (typeof deletes)[number] }) => {
        deletes.push(init.params);
        return Promise.resolve(deleteReply());
      },
    },
  };
  const session = { currency: signal('EUR'), memberId: signal(null), version: signal(0), readOnly: signal(false), changed: vi.fn() };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
  });
  const fixture = TestBed.createComponent(EntryDetailPage);
  fixture.componentRef.setInput('id', entry.id);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  /** Preme «Elimina» e conferma nella finestra. */
  const remove = async () => {
    Array.from(el.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Elimina'))
      ?.click();
    await settle(fixture);
    TestBed.inject(Confirm).close(true);
    await settle(fixture);
  };
  return { fixture, el, server, deletes, session, remove, gets: () => gets };
}

describe('Dettaglio movimento: valuta estera', () => {
  it('mostra l\'importo originale accanto a quello convertito, con il cambio, e le quote originali', async () => {
    const { el } = await detail(foreign);
    expect(text(el.querySelector('[data-testid=original-amount]'))).toBe('50,00 USD · 46,13 € (cambio 0,9225)');
    expect(text(el.querySelector('.detail__amount'))).toBe('46,13 €');
    const rows = Array.from(el.querySelectorAll('.shares__row')).map((r) => [
      text(r.querySelector('.shares__name')),
      text(r.querySelector('.shares__original')),
      text(r.querySelector('.shares__amount')),
    ]);
    expect(rows).toEqual([
      ['Anna', '25,00 USD', '23,07 €'],
      ['Bruno', '25,00 USD', '23,06 €'],
    ]);
  });

  it('movimento nella valuta del gruppo (o salvato prima della valuta estera): solo il totale', async () => {
    const { el } = await detail(old);
    expect(el.querySelector('[data-testid=original-amount]')).toBeNull();
    expect(el.querySelector('.shares__original')).toBeNull();
    expect(text(el.querySelector('.detail__amount'))).toBe('10,00 €');
  });
});

describe('Dettaglio movimento: eliminazione con expectedVersion', () => {
  it('manda la versione mostrata', async () => {
    const { deletes, remove, session } = await detail(foreign);
    await remove();
    expect(deletes).toEqual([{ path: { id: 'e1' }, query: { expectedVersion: 3 } }]);
    expect(session.changed).toHaveBeenCalled();
  });

  it('409 entry_conflict: non elimina, avvisa e mostra il movimento com\'è adesso', async () => {
    const conflict = (): Reply => ({
      error: { status: 409, title: 'Il movimento è stato modificato da qualcun altro nel frattempo.', code: 'entry_conflict', currentVersion: 4 },
      response: new Response(null, { status: 409 }),
    });
    const { el, server, deletes, remove, session, gets } = await detail(foreign, conflict);
    server.entry = { ...foreign, description: 'Hotel (corretto)', version: 4 };
    const before = gets();
    await remove();
    expect(deletes).toHaveLength(1);
    expect(session.changed).not.toHaveBeenCalled();
    expect(gets()).toBe(before + 1);
    expect(text(el.querySelector('.detail__title'))).toBe('Hotel (corretto)');
    const toast = TestBed.inject(Toasts).items().at(-1);
    expect(toast?.kind).toBe('error');
    expect(toast?.text).toContain('modificato da qualcun altro');
    // Dopo aver visto la versione nuova, eliminare di nuovo manda quella.
    await remove();
    expect(deletes[1].query).toEqual({ expectedVersion: 4 });
  });

  it('movimento senza version (record offline vecchio): elimina senza expectedVersion', async () => {
    const { deletes, remove } = await detail(old);
    await remove();
    expect(deletes).toEqual([{ path: { id: 'e1' }, query: {} }]);
  });
});

describe('Elenco movimenti: valuta estera', () => {
  it('importo originale sotto quello convertito; i movimenti vecchi senza i campi nuovi restano come prima', async () => {
    TestBed.resetTestingModule();
    const api = {
      client: {
        GET: (path: string) => {
          if (path === '/api/entries') return Promise.resolve(ok({ items: [foreign, { ...old, id: 'e2', description: 'Cena' }], totalCount: 2 }));
          return Promise.resolve(ok([]));
        },
      },
    };
    const session = {
      currency: signal('EUR'),
      memberId: signal(null),
      members: signal([]),
      version: signal(0),
      group: signal({ groupId: 'g1' }),
      readOnly: signal(false),
      // L'elenco include l'avviso delle novità, che legge le attività salvate da OfflineSync.
      loadState: signal('idle'),
      offline: signal(false),
    };
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
    });
    const fixture = TestBed.createComponent(EntryListPage);
    await settle(fixture);
    const amounts = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.entry__amounts')).map((a) => [
      text(a.querySelector('.entry__amount')),
      text(a.querySelector('.entry__original')),
    ]);
    expect(amounts).toEqual([
      ['46,13 €', '50,00 USD'],
      ['10,00 €', ''],
    ]);
  });
});
