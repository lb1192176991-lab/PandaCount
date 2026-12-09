import { ChangeDetectionStrategy, Component, computed, inject, input, type OnInit, output, signal } from '@angular/core';
import { ApiError, GroupApi, type Member, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import {
  formatIban,
  ibanError,
  MAX_PAYMENT_NOTE_LENGTH,
  MAX_PAYPAL_ME_LENGTH,
  normalizeIban,
  normalizePaypalMe,
  paypalMeError,
} from '../core/domain/payment';
import { inputValue, Toasts } from '../core/ui/ui';

/**
 * Dati di pagamento di un membro (pagina Membri): IBAN, nome PayPal.me e una nota. Il server valida comunque;
 * qui IBAN e PayPal.me si controllano prima di inviare, e gli errori restano accanto al campo.
 */
@Component({
  selector: 'app-payment-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="payment-form stack" (submit)="save($event)" [attr.aria-label]="formLabel()">
      <p class="muted small" i18n="@@balances.payment.hint">
        Servono agli altri per mandarti i soldi dei rimborsi. Li vede chiunque abbia il link del gruppo e restano nello storico
        delle modifiche: scrivi solo quello che vuoi condividere con il gruppo.
      </p>
      <label class="field">
        <span class="field__label" i18n="@@balances.payment.ibanLabel">IBAN</span>
        <input
          class="input input--mono"
          maxlength="50"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          placeholder="IT60 X054 2811 1010 0000 0123 456"
          [value]="iban()"
          (input)="iban.set(value($event))"
          (blur)="formatIbanField()"
          [attr.aria-invalid]="!!ibanMessage()"
          aria-describedby="payment-iban-help"
          data-testid="payment-iban-input"
        />
        <span id="payment-iban-help" class="field__help" [class.field__help--error]="!!ibanMessage()">
          @if (ibanMessage(); as err) {
            {{ err }}
          } @else {
            <ng-container i18n="@@balances.payment.ibanHelp">Per i bonifici. Gli spazi non contano.</ng-container>
          }
        </span>
      </label>
      <label class="field">
        <span class="field__label" i18n="@@balances.payment.paypalLabel">PayPal.me</span>
        <input
          class="input"
          [attr.maxlength]="60"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="mariorossi"
          [value]="paypal()"
          (input)="paypal.set(value($event))"
          [attr.aria-invalid]="!!paypalMessage()"
          aria-describedby="payment-paypal-help"
          data-testid="payment-paypal-input"
        />
        <span id="payment-paypal-help" class="field__help" [class.field__help--error]="!!paypalMessage()">
          @if (paypalMessage(); as err) {
            {{ err }}
          } @else {
            <ng-container i18n="@@balances.payment.paypalHelp">Il nome del tuo link paypal.me (al massimo {{ maxPaypal }} lettere e cifre), o il link intero.</ng-container>
          }
        </span>
      </label>
      <label class="field">
        <span class="field__label" i18n="@@balances.payment.noteLabel">Nota</span>
        <input
          class="input"
          [attr.maxlength]="maxNote"
          autocomplete="off"
          placeholder="Satispay: 333 1234567"
          i18n-placeholder="@@balances.payment.notePlaceholder"
          [value]="note()"
          (input)="note.set(value($event))"
          [attr.aria-invalid]="!!serverErrors()['payment.note']"
          aria-describedby="payment-note-help"
          data-testid="payment-note-input"
        />
        <span id="payment-note-help" class="field__help" [class.field__help--error]="!!serverErrors()['payment.note']">
          @if (serverErrors()['payment.note']; as err) {
            {{ err }}
          } @else {
            <ng-container i18n="@@balances.payment.noteHelp">Altri modi per pagarti (Satispay, contanti…), al massimo {{ maxNote }} caratteri.</ng-container>
          }
        </span>
      </label>
      <div class="row">
        <button type="submit" class="btn btn--primary" [disabled]="busy() || offline()" i18n="@@common.save">Salva</button>
        <button type="button" class="btn btn--ghost" (click)="closed.emit()" i18n="@@common.cancel">Annulla</button>
      </div>
    </form>
  `,
})
export class PaymentForm implements OnInit {
  readonly member = input.required<Member>();
  /** Chiuso con «Annulla» o dopo il salvataggio. */
  readonly closed = output<void>();

  private readonly api = inject(GroupApi);
  private readonly session = inject(GroupSession);
  private readonly toasts = inject(Toasts);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly value = inputValue;
  protected readonly maxNote = MAX_PAYMENT_NOTE_LENGTH;
  protected readonly maxPaypal = MAX_PAYPAL_ME_LENGTH;

  protected readonly iban = signal('');
  protected readonly paypal = signal('');
  protected readonly note = signal('');
  protected readonly busy = signal(false);
  /** Gli errori si mostrano dopo il primo tentativo di salvare (non mentre si scrive). */
  private readonly submitted = signal(false);
  /** Errori per campo arrivati dal server (`payment.iban`, …), finché il campo non cambia. */
  protected readonly serverErrors = signal<Record<string, string>>({});

  protected readonly ibanMessage = computed(() => (this.submitted() ? ibanError(this.iban()) : null) ?? this.serverErrors()['payment.iban'] ?? null);
  protected readonly paypalMessage = computed(
    () => (this.submitted() ? paypalMeError(this.paypal()) : null) ?? this.serverErrors()['payment.paypalMe'] ?? null,
  );

  ngOnInit(): void {
    const p = this.member().payment;
    this.iban.set(p?.iban ? formatIban(p.iban) : '');
    this.paypal.set(p?.paypalMe ?? '');
    this.note.set(p?.note ?? '');
  }

  protected formLabel(): string {
    return $localize`:@@balances.payment.formLabel:Dati di pagamento di ${this.member().name}:name:`;
  }

  /** Uscendo dal campo l'IBAN valido si riscrive in gruppi di quattro, più facile da ricontrollare. */
  protected formatIbanField(): void {
    const iban = normalizeIban(this.iban());
    if (iban && !ibanError(iban)) this.iban.set(formatIban(iban));
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    this.submitted.set(true);
    this.serverErrors.set({});
    if (ibanError(this.iban()) || paypalMeError(this.paypal())) return;
    const payment = {
      iban: normalizeIban(this.iban()) || null,
      paypalMe: normalizePaypalMe(this.paypal()) || null,
      note: this.note().trim() || null,
    };
    this.busy.set(true);
    try {
      await unwrap(this.api.client.PUT('/api/members/{id}', { params: { path: { id: this.member().id } }, body: { payment } }));
      await this.session.reloadMembers();
      this.session.changed();
      this.toasts.show($localize`:@@balances.payment.saved:Dati di pagamento aggiornati.`, 'success');
      this.closed.emit();
    } catch (err) {
      const fields = err instanceof ApiError ? err.fieldErrors : {};
      const mine = Object.fromEntries(Object.entries(fields).filter(([k]) => k.startsWith('payment.')).map(([k, v]) => [k, v.join(' ')]));
      this.serverErrors.set(mine);
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
