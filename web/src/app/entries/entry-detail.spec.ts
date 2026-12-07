import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { GroupApi } from '../core/http/api';
import { GroupSession } from '../core/group/session';
import { EntryDetailPage } from './entry-detail';

type Resolver = (r: { data?: unknown; error?: unknown; response: Response }) => void;

describe('EntryDetailPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('scarta le risposte superate e in caso di errore non mostra il movimento precedente', async () => {
    const pending: { path: string; id: string; resolve: Resolver }[] = [];
    const api = {
      client: {
        GET: (path: string, opts: { params: { path: { id: string } } }) =>
          new Promise((resolve) => pending.push({ path, id: opts.params.path.id, resolve })),
      },
    };
    const session = { currency: signal('EUR'), memberId: signal(null), version: signal(0), readOnly: signal(false), changed: () => undefined };
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
    });
    const fixture = TestBed.createComponent(EntryDetailPage);
    fixture.componentRef.setInput('id', 'e1');
    const page = fixture.componentInstance;
    const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
    const entry = (id: string) => ({ id, description: id, date: '2026-12-01', type: 'expense', totalCents: 100, shares: [], deletedAt: null });
    const first = page.load('e1');
    const second = page.load('e2');
    // Risponde prima la richiesta nuova, poi quella vecchia.
    for (const p of pending.filter((p) => p.id === 'e2')) p.resolve(ok(p.path.endsWith('history') ? [] : entry('e2')));
    await second;
    for (const p of pending.filter((p) => p.id === 'e1')) p.resolve(ok(p.path.endsWith('history') ? [] : entry('e1')));
    await first;
    expect((page as unknown as { entry: () => { id: string } | null }).entry()?.id).toBe('e2');
    const failing = page.load('e2');
    for (const p of pending.slice(-2)) p.resolve({ error: undefined, response: new Response(null, { status: 404 }) });
    await failing;
    expect((page as unknown as { entry: () => unknown }).entry()).toBeNull();
  });
});
