import { ChangeDetectionStrategy, Component, type Signal, computed, input, signal } from '@angular/core';
import type { Schemas } from '../core/http/api';
import { parseRate, rateFromApi, rateToInput } from '../core/domain/currency';
import { inputValue } from '../core/ui/ui';
import { currencyErrorOf, foreignCurrencyOf } from './entry-request';

/**
 * Valuta e cambio del form del movimento. Lo crea il form (che li usa per totale, conversione e richiesta) e
 * lo passa a <app-currency-fields>, che mostra i due campi.
 */
export class CurrencyDraft {
  /** Valuta scritta nel form: quella del gruppo, oppure un codice ISO diverso (movimento in valuta estera). */
  readonly text = signal('');
  readonly rateText = signal('');
  /** Valute estere già usate nel gruppo con l'ultimo cambio (GET /api/entries/currencies). */
  private readonly used = signal<Schemas['EntryCurrencyDto'][]>([]);
  /** Il cambio nel campo l'ha messo il form (ultimo usato, o quello salvato): cambiando valuta si sostituisce. */
  private rateAuto = true;
  /** Il cambio mostrato è l'ultimo usato per quella valuta: il form invita a controllarlo. */
  readonly rateFromHistory = signal(false);

  /** Codice della valuta estera, o null se il movimento è nella valuta del gruppo (o il codice non è valido). */
  readonly foreign = computed(() => foreignCurrencyOf(this.text(), this.groupCurrency()));
  readonly error = computed(() => currencyErrorOf(this.text()));
  /** Valuta in cui si scrivono totale e quote. */
  readonly display = computed(() => this.foreign() ?? this.groupCurrency());
  readonly options = computed(() => {
    const group = this.groupCurrency();
    return [group, ...this.used().map((c) => c.currency).filter((c) => c !== group)];
  });
  readonly rate = computed(() => (this.foreign() ? parseRate(this.rateText()).rate : null));
  readonly rateError = computed(() => parseRate(this.rateText()).error ?? '');

  constructor(readonly groupCurrency: Signal<string>) {}

  /** Elenco delle valute già usate, arrivato dal server. */
  setUsed(list: Schemas['EntryCurrencyDto'][]): void {
    this.used.set(list);
    // La valuta è stata scritta prima che arrivasse l'elenco: il cambio si precompila adesso.
    if (this.foreign() && this.rateText() === '') this.prefillRate();
  }

  /** Valuta e cambio di un movimento salvato (o la valuta del gruppo senza cambio). */
  reset(text: string, rateText = ''): void {
    this.text.set(text);
    this.rateText.set(rateText);
    this.rateAuto = true;
    this.rateFromHistory.set(false);
  }

  setCurrency(text: string): void {
    const before = this.foreign();
    this.text.set(text.toUpperCase());
    if (this.foreign() !== before && (this.rateAuto || this.rateText() === '')) this.prefillRate();
  }

  /** Cambio precompilato con l'ultimo usato per la valuta scelta (vuoto se non è mai stata usata). */
  private prefillRate(): void {
    const code = this.foreign();
    const last = code ? rateFromApi(this.used().find((c) => c.currency === code)?.exchangeRate) : null;
    this.rateText.set(last ? rateToInput(last) : '');
    this.rateAuto = true;
    this.rateFromHistory.set(last !== null);
  }

  setRate(text: string): void {
    this.rateText.set(text);
    this.rateAuto = false;
    this.rateFromHistory.set(false);
  }
}

/** Campi «Valuta» e «Cambio» del form del movimento (il cambio compare solo con una valuta estera). */
@Component({
  selector: 'app-currency-fields',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="grid-2">
      <label class="field">
        <span class="field__label" i18n="@@entries.currency.label">Valuta</span>
        <input
          class="input"
          list="currencies"
          maxlength="3"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          [value]="currency().text()"
          (input)="currency().setCurrency(value($event))"
          [attr.aria-invalid]="!!currency().error()"
          aria-describedby="currency-help"
        />
        <datalist id="currencies">
          @for (c of currency().options(); track c) {
            <option [value]="c"></option>
          }
        </datalist>
        <span id="currency-help" class="field__help" [class.field__help--error]="!!currency().error()">
          @if (currency().error()) {
            {{ currency().error() }}
          } @else if (currency().foreign()) {
            <ng-container i18n="@@entries.currency.foreignHelp">Saldi e quote restano in {{ currency().groupCurrency() }}, convertiti con il cambio.</ng-container>
          } @else {
            <ng-container i18n="@@entries.currency.groupHelp"
              >{{ currency().groupCurrency() }} è la valuta del gruppo. Per una spesa in un'altra valuta scrivi il codice, es. USD.</ng-container
            >
          }
        </span>
      </label>
      @if (currency().foreign(); as fc) {
        <label class="field">
          <span class="field__label" i18n="@@entries.currency.rateLabel">Cambio: 1 {{ fc }} in {{ currency().groupCurrency() }}</span>
          <input
            class="input input--amount"
            inputmode="decimal"
            autocomplete="off"
            placeholder="0,0000"
            [value]="currency().rateText()"
            (input)="currency().setRate(value($event))"
            [attr.aria-invalid]="(touched() || currency().rateText() !== '') && !currency().rate()"
            aria-describedby="rate-help"
          />
          <span id="rate-help" class="field__help" [class.field__help--error]="currency().rateText() !== '' && !currency().rate()">
            @if (currency().rateText() !== '' && currency().rateError(); as err) {
              {{ err }}
            } @else if (currency().rateFromHistory()) {
              <ng-container i18n="@@entries.currency.rateFromHistory">Ultimo cambio usato per {{ fc }}: controlla che valga ancora.</ng-container>
            } @else {
              <ng-container i18n="@@entries.currency.rateHelp">Quanto vale 1 {{ fc }} in {{ currency().groupCurrency() }}, es. 0,9225.</ng-container>
            }
          </span>
        </label>
      }
    </div>
  `,
})
export class CurrencyFields {
  readonly currency = input.required<CurrencyDraft>();
  /** Il form ha provato a salvare: il cambio mancante si segna come non valido anche se il campo è vuoto. */
  readonly touched = input(false);

  protected readonly value = inputValue;
}
