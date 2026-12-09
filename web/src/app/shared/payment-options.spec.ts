import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { MemberPayment } from '../core/domain/payment';
import { Toasts } from '../core/ui/ui';
import { PaymentOptions } from './payment-options';

@Component({
  imports: [PaymentOptions],
  template: `<app-payment-options [payment]="payment()" name="Bruno" [amountCents]="1230" [currency]="currency()" />`,
})
class Host {
  readonly payment = signal<MemberPayment>({ iban: 'IT60X0542811101000000123456', paypalMe: 'bruno82', note: 'Satispay: 333 1234567' });
  readonly currency = signal('EUR');
}

describe('PaymentOptions', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, host: fixture.componentInstance, toasts: TestBed.inject(Toasts) };
  }

  it('IBAN a gruppi di quattro, PayPal con importo in euro e nota; gruppo con etichetta', () => {
    const { el } = setup();
    const group = el.querySelector('app-payment-options')!;
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-label')).toBe('Come pagare Bruno');
    expect(el.querySelector('[data-testid="payment-iban"]')?.textContent).toBe('IT60 X054 2811 1010 0000 0123 456');
    const button = el.querySelector('button')!;
    expect(button.textContent?.trim()).toBe('Copia IBAN');
    expect(button.getAttribute('aria-label')).toBe('Copia IBAN di Bruno');
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="payment-paypal"]')!;
    expect(link.getAttribute('href')).toBe('https://paypal.me/bruno82/12.30EUR');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.textContent?.trim()).toBe('Paga con PayPal');
    expect(link.getAttribute('aria-label')).toMatch(/^Paga con PayPal 12,30\s€ a Bruno \(si apre in una nuova scheda\)$/);
    expect(el.querySelector('[data-testid="payment-note"]')?.textContent).toBe('Satispay: 333 1234567');
  });

  it("con un'altra valuta il link PayPal non ha l'importo; mostra solo i dati che ci sono", () => {
    const { el, host, fixture } = setup();
    host.currency.set('USD');
    host.payment.set({ iban: null, paypalMe: 'bruno82', note: null });
    fixture.detectChanges();
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="payment-paypal"]')!;
    expect(link.getAttribute('href')).toBe('https://paypal.me/bruno82');
    expect(link.getAttribute('aria-label')).toContain("l'importo lo scrivi tu");
    expect(el.querySelector('[data-testid="payment-iban"]')).toBeNull();
    expect(el.querySelector('button')).toBeNull();
    expect(el.querySelector('[data-testid="payment-note"]')).toBeNull();
  });

  it('«Copia IBAN» copia l\'IBAN senza spazi e lo dice (aria-live); se non riesce invita a copiarlo a mano', async () => {
    const { el, toasts } = setup();
    const show = vi.spyOn(toasts, 'show');
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    el.querySelector('button')!.click();
    await new Promise((r) => setTimeout(r));
    expect(writeText).toHaveBeenCalledWith('IT60X0542811101000000123456');
    expect(show).toHaveBeenCalledWith('IBAN di Bruno copiato.', 'success');

    writeText.mockImplementation(() => Promise.reject(new Error('negato')));
    el.querySelector('button')!.click();
    await new Promise((r) => setTimeout(r));
    expect(show).toHaveBeenLastCalledWith("Copia non riuscita: seleziona l'IBAN e copialo a mano.", 'error');
  });
});
