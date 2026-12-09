import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { GroupApi, type Member } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { Toasts } from '../core/ui/ui';
import { PaymentForm } from './payment-form';

@Component({
  imports: [PaymentForm],
  template: `<app-payment-form [member]="member()" (closed)="closed = closed + 1" />`,
})
class Host {
  readonly member = signal({
    id: 'b',
    name: 'Bruno',
    isArchived: false,
    createdAt: '2026-12-01T10:00:00Z',
    isProtected: false,
    payment: { iban: 'DE89370400440532013000', paypalMe: null, note: 'Contanti' },
  } as Member);
  closed = 0;
}

function setup(put: (body: unknown) => Promise<unknown>) {
  TestBed.resetTestingModule();
  const calls: unknown[] = [];
  const api = {
    client: {
      PUT: (_path: string, opts: { params: { path: { id: string } }; body: unknown }) => {
        calls.push({ id: opts.params.path.id, body: opts.body });
        return put(opts.body);
      },
    },
  };
  const session = { reloadMembers: vi.fn(() => Promise.resolve()), changed: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      { provide: GroupApi, useValue: api },
      { provide: GroupSession, useValue: session },
      { provide: Connectivity, useValue: { offline: signal(false) } },
    ],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const input = (id: string) => el.querySelector<HTMLInputElement>(`[data-testid="payment-${id}-input"]`)!;
  const type = (id: string, value: string) => {
    input(id).value = value;
    input(id).dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const submit = async () => {
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await new Promise((r) => setTimeout(r));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { fixture, el, calls, session, input, type, submit, toasts: TestBed.inject(Toasts) };
}

const ok = (data: unknown) => Promise.resolve({ data, response: new Response(null, { status: 200 }) });

describe('PaymentForm', () => {
  afterEach(() => vi.restoreAllMocks());

  it('parte dai dati salvati, con l\'IBAN a gruppi di quattro e l\'avviso che li vedono tutti', () => {
    const { el, input } = setup(() => ok({}));
    expect(input('iban').value).toBe('DE89 3704 0044 0532 0130 00');
    expect(input('paypal').value).toBe('');
    expect(input('note').value).toBe('Contanti');
    expect(el.querySelector('form')?.getAttribute('aria-label')).toBe('Dati di pagamento di Bruno');
    expect(el.textContent).toContain('Li vede chiunque abbia il link del gruppo');
    // Ogni campo ha l'etichetta e il suo aiuto collegato.
    expect(input('iban').closest('label')?.querySelector('.field__label')?.textContent).toBe('IBAN');
    expect(input('iban').getAttribute('aria-describedby')).toBe('payment-iban-help');
  });

  it('IBAN o PayPal.me sbagliati: errore accanto al campo, niente richiesta', async () => {
    const { el, calls, type, submit, input } = setup(() => ok({}));
    type('iban', 'IT60X0542811101000000123457');
    type('paypal', 'bruno rossi');
    expect(input('iban').getAttribute('aria-invalid')).toBe('false'); // mentre si scrive, niente errori
    await submit();
    expect(calls).toEqual([]);
    expect(input('iban').getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('#payment-iban-help')?.textContent).toContain("L'IBAN non è valido");
    expect(input('paypal').getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('#payment-paypal-help')?.textContent).toContain('solo lettere e cifre');
  });

  it('salva i dati normalizzati (vuoto = tolto), ricarica i membri e si chiude', async () => {
    const { fixture, calls, session, type, submit, toasts } = setup(() => ok({}));
    const show = vi.spyOn(toasts, 'show');
    type('iban', ' it60 x054 2811 1010 0000 0123 456 ');
    type('paypal', 'https://paypal.me/bruno82');
    type('note', '   ');
    await submit();
    expect(calls).toEqual([{ id: 'b', body: { payment: { iban: 'IT60X0542811101000000123456', paypalMe: 'bruno82', note: null } } }]);
    expect(session.reloadMembers).toHaveBeenCalled();
    expect(session.changed).toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith('Dati di pagamento aggiornati.', 'success');
    expect(fixture.componentInstance.closed).toBe(1);
  });

  it('errore del server su un campo: resta accanto al campo e il form resta aperto', async () => {
    const { fixture, el, input, submit } = setup(() =>
      Promise.resolve({
        error: { title: 'Dati non validi.', errors: { 'payment.note': ['La nota contiene caratteri non ammessi.'] } },
        response: new Response(null, { status: 400 }),
      }),
    );
    await submit();
    expect(input('note').getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('#payment-note-help')?.textContent?.trim()).toBe('La nota contiene caratteri non ammessi.');
    expect(fixture.componentInstance.closed).toBe(0);
  });
});
