import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { type AuditEvent, GroupApi } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { Confirm, Toasts } from '../core/ui/ui';
import { EntryHistory } from './entry-history';

const snapshot = (totalCents: number) => ({ description: 'Cena', type: 'expense', totalCents, deletedAt: null });
const events = [
  { id: 1, createdAt: '2026-12-01T10:00:00Z', actor: 'Anna', action: 'created', entityType: 'entry', entityId: 'e1', before: null, after: snapshot(1000) },
  {
    id: 2,
    createdAt: '2026-12-02T10:00:00Z',
    actor: 'Bruno',
    action: 'updated',
    entityType: 'entry',
    entityId: 'e1',
    before: snapshot(1000),
    after: snapshot(2000),
  },
] as unknown as AuditEvent[];

function setup(options: { readOnly?: boolean; offline?: boolean; saved?: boolean; fail?: boolean } = {}) {
  const posts: { path: string; eventId: number }[] = [];
  const api = {
    client: {
      POST: (path: string, opts: { params: { path: { eventId: number } } }) => {
        posts.push({ path, eventId: opts.params.path.eventId });
        return Promise.resolve(
          options.fail
            ? { error: { title: "Non c'è nulla da annullare: il movimento è già com'era prima di questa modifica." }, response: new Response(null, { status: 409 }) }
            : { data: { entriesRestored: 1, entriesDeleted: 0, skipped: [] }, response: new Response(null, { status: 200 }) },
        );
      },
    },
  };
  let changed = 0;
  const session = { currency: signal('EUR'), readOnly: signal(options.readOnly ?? false), changed: () => changed++ };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: GroupApi, useValue: api },
      { provide: GroupSession, useValue: session },
      { provide: Connectivity, useValue: { offline: signal(options.offline ?? false) } },
    ],
  });
  const fixture = TestBed.createComponent(EntryHistory);
  fixture.componentRef.setInput('events', events);
  fixture.componentRef.setInput('saved', options.saved ?? false);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const buttons = () => Array.from(el.querySelectorAll<HTMLButtonElement>('.event-actions button'));
  return { fixture, el, buttons, posts, changed: () => changed, confirm: TestBed.inject(Confirm), toasts: TestBed.inject(Toasts) };
}

const tick = () => new Promise((r) => setTimeout(r));

describe('EntryHistory', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("mostra la cronologia dalla più recente con «Torna a com'era prima» su ogni voce", () => {
    const { el, buttons } = setup();
    const lines = Array.from(el.querySelectorAll('.event__line')).map((l) => l.textContent?.replace(/\s+/g, ' ').trim());
    expect(lines).toEqual(['Bruno ha modificato la spesa «Cena»', 'Anna ha aggiunto la spesa «Cena»']);
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(["Torna a com'era prima", "Torna a com'era prima"]);
    expect(buttons().every((b) => !b.disabled)).toBe(true);
  });

  it("chiede conferma, annulla quell'evento e fa ricaricare il dettaglio", async () => {
    const { fixture, buttons, posts, changed, confirm, toasts } = setup();
    buttons()[0].click();
    expect(confirm.pending()?.title).toBe("Riportare «Cena» a com'era prima?");
    confirm.close(false);
    await tick();
    expect(posts).toEqual([]);

    buttons()[0].click();
    confirm.close(true);
    await tick();
    fixture.detectChanges();
    expect(posts).toEqual([{ path: '/api/audit/{eventId}/revert', eventId: 2 }]);
    expect(changed()).toBe(1);
    expect(toasts.items().at(-1)?.text).toBe("Il movimento è tornato com'era prima.");
  });

  it("annullare l'aggiunta avvisa che il movimento verrà eliminato; l'errore del server finisce in un messaggio", async () => {
    const { buttons, changed, confirm, toasts } = setup({ fail: true });
    buttons()[1].click();
    expect(confirm.pending()).toMatchObject({ title: "Annullare l'aggiunta di «Cena»?", danger: true });
    confirm.close(true);
    await tick();
    expect(changed()).toBe(0);
    expect(toasts.items().at(-1)).toMatchObject({ kind: 'error', text: expect.stringContaining("Non c'è nulla da annullare") });
  });

  it('gruppo archiviato: niente pulsanti; offline o storico salvato: disattivati', () => {
    expect(setup({ readOnly: true }).buttons()).toEqual([]);
    TestBed.resetTestingModule();
    const offline = setup({ offline: true });
    expect(offline.buttons().every((b) => b.disabled)).toBe(true);
    TestBed.resetTestingModule();
    expect(setup({ saved: true }).buttons().every((b) => b.disabled)).toBe(true);
  });
});
