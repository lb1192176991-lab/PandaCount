import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { formatIban, type MemberPayment, paypalMeUrl } from '../core/domain/payment';
import { formatCents } from '../core/domain/money';
import { Toasts } from '../core/ui/ui';
import { copyLink } from './copy-link';
import { Icon } from './icon';

/**
 * Come pagare un membro (sotto un rimborso suggerito): IBAN con «Copia IBAN», link «Paga con PayPal» e la nota.
 * Funziona anche offline, con i dati dei membri salvati sul dispositivo: non modifica nulla.
 */
@Component({
  selector: 'app-payment-options',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: { class: 'payment-options', role: 'group', '[attr.aria-label]': 'groupLabel()' },
  template: `
    @if (payment().iban; as iban) {
      <span class="payment-options__iban">
        <span class="payment-options__label" i18n="@@shared.paymentOptions.ibanLabel">IBAN</span>
        <span class="payment-options__value" data-testid="payment-iban">{{ formatIban(iban) }}</span>
      </span>
      <button type="button" class="btn btn--small btn--ghost" [attr.aria-label]="copyIbanLabel()" (click)="copyIban(iban)">
        <app-icon name="copy" /> <ng-container i18n="@@shared.paymentOptions.copyIban">Copia IBAN</ng-container>
      </button>
    }
    @if (paypalUrl(); as url) {
      <a class="btn btn--small btn--ghost" [href]="url" target="_blank" rel="noopener noreferrer" [attr.aria-label]="paypalLabel()" data-testid="payment-paypal">
        <app-icon name="wallet" /> <ng-container i18n="@@shared.paymentOptions.paypal">Paga con PayPal</ng-container>
      </a>
    }
    @if (payment().note; as note) {
      <p class="payment-options__note" data-testid="payment-note">{{ note }}</p>
    }
  `,
})
export class PaymentOptions {
  readonly payment = input.required<MemberPayment>();
  /** Chi riceve i soldi. */
  readonly name = input.required<string>();
  readonly amountCents = input.required<number>();
  readonly currency = input.required<string>();

  private readonly toasts = inject(Toasts);
  protected readonly formatIban = formatIban;

  /** Con l'euro il link porta già l'importo; con altre valute solo il nome. */
  protected readonly paypalUrl = computed(() => {
    const name = this.payment().paypalMe;
    return name ? paypalMeUrl(name, this.amountCents(), this.currency()) : null;
  });

  // Etichette con il nome: i18n-aria-label con interpolazione non viene applicato (Angular 22).
  protected groupLabel(): string {
    return $localize`:@@shared.paymentOptions.groupLabel:Come pagare ${this.name()}:name:`;
  }

  protected copyIbanLabel(): string {
    return $localize`:@@shared.paymentOptions.copyIbanLabel:Copia IBAN di ${this.name()}:name:`;
  }

  protected paypalLabel(): string {
    return this.currency() === 'EUR'
      ? $localize`:@@shared.paymentOptions.paypalLabelAmount:Paga con PayPal ${formatCents(this.amountCents(), this.currency())}:amount: a ${this.name()}:name: (si apre in una nuova scheda)`
      : $localize`:@@shared.paymentOptions.paypalLabel:Paga con PayPal a ${this.name()}:name: (si apre in una nuova scheda; l'importo lo scrivi tu)`;
  }

  /** Si copia senza spazi: è la forma che le app delle banche accettano sempre. */
  protected copyIban(iban: string): Promise<void> {
    return copyLink(
      this.toasts,
      iban,
      $localize`:@@shared.paymentOptions.ibanCopied:IBAN di ${this.name()}:name: copiato.`,
      $localize`:@@shared.paymentOptions.ibanCopyFailed:Copia non riuscita: seleziona l'IBAN e copialo a mano.`,
    );
  }
}
