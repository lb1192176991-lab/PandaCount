import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AdminGroup, AuditEvent } from '../core/http/api';
import { Confirm } from '../core/ui/ui';
import { AdminHistory } from './admin-history';

const group = { id: 'g1', name: 'Casa', currency: 'EUR', isArchived: false } as AdminGroup;
const events = [
  {
    id: 5,
    createdAt: '2026-12-02T10:00:00.123456Z',
    actor: 'admin',
    action: 'updated',
    entityType: 'group',
    entityId: 'g1',
    before: { name: 'Casa vecchia' },
    after: { name: 'Casa' },
  },
  {
    id: 4,
    createdAt: '2026-12-01T10:00:00Z',
    actor: 'Anna',
    action: 'created',
    entityType: 'entry',
    entityId: 'e1',
    before: null,
    after: { description: 'Cena', type: 'expense', totalCents: 1000 },
  },
  { id: 3, createdAt: '2026-12-01T09:00:00Z', actor: 'admin', action: 'tokenRotated', entityType: 'group', entityId: 'g1', before: null, after: null },
] as unknown as AuditEvent[];
const revertResult = {
  entriesRestored: 0,
  entriesDeleted: 1,
  membersRestored: 0,
  membersDeleted: 0,
  membersArchived: 0,
  groupRestored: false,
  skipped: [],
  eventIds: [],
};

interface Call {
  method: string;
  path: string;
  opts: { params: { path: Record<string, unknown>; query?: Record<string, unknown> }; body?: { timestamp?: string; dryRun?: boolean } };
}

function setup() {
  const calls: Call[] = [];
  const ok = (data: unknown) => Promise.resolve({ data, response: new Response(null, { status: 200 }) });
  const client = {
    GET: (path: string, opts: Call['opts']) => {
      calls.push({ method: 'GET', path, opts });
      return ok({ items: events, page: 1, pageSize: 20, totalCount: events.length });
    },
    POST: (path: string, opts: Call['opts']) => {
      calls.push({ method: 'POST', path, opts });
      return ok({ ...revertResult, dryRun: opts.body?.dryRun ?? false });
    },
  };
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(AdminHistory);
  fixture.componentRef.setInput('group', group);
  fixture.componentRef.setInput('client', client);
  let changed = 0;
  fixture.componentInstance.changed.subscribe(() => changed++);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const button = (text: string, nth = 0) =>
    Array.from(el.querySelectorAll('button')).filter((b) => b.textContent?.replace(/\s+/g, ' ').trim().startsWith(text))[nth];
  const settle = async () => {
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();
  };
  return { fixture, el, calls, button, settle, changed: () => changed, confirm: TestBed.inject(Confirm) };
}

describe('AdminHistory', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('chiuso non chiama nulla; aperto elenca gli eventi e offre «Annulla» solo dove serve', async () => {
    const { el, calls, button, settle } = setup();
    expect(calls).toEqual([]);
    button('Storico').click();
    await settle();
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/admin/groups/{id}/audit',
      opts: { params: { path: { id: 'g1' }, query: { page: 1, pageSize: 20 } } },
    });
    const rows = Array.from(el.querySelectorAll('.events > li'));
    expect(rows).toHaveLength(3);
    // Modifica del gruppo e movimento: annullabili. Link rigenerato: no.
    expect(rows.map((r) => Array.from(r.querySelectorAll('button')).some((b) => b.textContent?.includes('Annulla')))).toEqual([true, true, false]);
    expect(rows.every((r) => r.textContent?.includes('Riporta il gruppo a qui'))).toBe(true);
  });

  it('annulla un evento dopo la conferma e avvisa il genitore', async () => {
    const { calls, button, settle, changed, confirm } = setup();
    button('Storico').click();
    await settle();
    button('Annulla', 1).click();
    expect(confirm.pending()?.title).toBe("Annullare l'aggiunta di «Cena»?");
    confirm.close(true);
    await settle();
    await settle();
    expect(calls.filter((c) => c.method === 'POST')).toMatchObject([
      { path: '/api/admin/groups/{id}/audit/{eventId}/revert', opts: { params: { path: { id: 'g1', eventId: 4 } } } },
    ]);
    expect(changed()).toBe(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2); // elenco ricaricato
  });

  it("«Riporta il gruppo a qui»: prima l'anteprima (dryRun) con l'istante esatto dell'evento, poi la conferma", async () => {
    const { el, calls, button, settle, changed, confirm } = setup();
    button('Storico').click();
    await settle();
    button('Riporta il gruppo a qui', 0).click();
    await settle();
    const posts = () => calls.filter((c) => c.method === 'POST');
    expect(posts()).toMatchObject([
      { path: '/api/admin/groups/{id}/revert-to', opts: { body: { timestamp: '2026-12-02T10:00:00.123456Z', dryRun: true } } },
    ]);
    const preview = el.querySelector('[data-testid="revert-preview"]');
    expect(preview?.textContent).toContain('1 movimento eliminato');
    expect(changed()).toBe(0);

    button('Riporta il gruppo a questa data').click();
    expect(confirm.pending()?.danger).toBe(true);
    confirm.close(true);
    await settle();
    await settle();
    expect(posts()[1]).toMatchObject({ opts: { body: { timestamp: '2026-12-02T10:00:00.123456Z', dryRun: false } } });
    expect(changed()).toBe(1);
    expect(el.querySelector('[data-testid="revert-preview"]')).toBeNull();
  });

  it('la data scritta a mano è nel fuso del dispositivo', async () => {
    const { el, calls, button, settle } = setup();
    button('Storico').click();
    await settle();
    const input = el.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    input.value = '2026-12-01T12:30:00';
    input.dispatchEvent(new Event('input'));
    await settle();
    button('Anteprima').click();
    await settle();
    expect(calls.at(-1)).toMatchObject({ opts: { body: { timestamp: new Date(2026, 11, 1, 12, 30, 0).toISOString(), dryRun: true } } });
  });
});
