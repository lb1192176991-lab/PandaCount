import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { type AdminGroup, type ApiClient, unwrap } from '../core/http/api';
import { normalizeCurrency } from '../core/domain/currency';
import { Toasts, inputValue, messageOf } from '../core/ui/ui';
import { Icon } from '../shared/icon';

/**
 * Amministrazione: corregge la valuta di un gruppo (pulsante «Valuta» accanto a «Rinomina»).
 * Cambia solo l'etichetta: gli importi restano gli stessi numeri, e il form lo dice prima di salvare.
 * Il client (con il token admin in memoria) arriva dalla pagina: qui non si conserva nessun token.
 */
@Component({
  selector: 'app-group-currency',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: { class: 'contents' },
  template: `
    <button type="button" class="btn btn--small btn--ghost" [attr.aria-expanded]="open()" [disabled]="disabled() || busy()" (click)="toggle()" i18n="@@admin.currency.toggle">
      <app-icon name="currency" /> Valuta
    </button>
    @if (open()) {
      <form class="currency-edit stack" (submit)="save($event)">
        <p class="banner banner--warning" role="note">
          <app-icon name="alert" />
          <span i18n="@@admin.currency.warning">
            Cambia solo l'etichetta della valuta di «{{ group().name }}»: <strong>gli importi non vengono convertiti</strong>
            (10,00 {{ group().currency }} diventano 10,00 nella nuova valuta). Serve a correggere una valuta scelta per sbaglio.
          </span>
        </p>
        <div class="inline-form inline-form--tight">
          <label class="field field--currency">
            <span class="field__label" i18n="@@admin.currency.label">Nuova valuta</span>
            <input
              class="input"
              maxlength="3"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              [value]="text()"
              (input)="text.set(value($event).toUpperCase())"
              [attr.aria-invalid]="text() !== '' && !code()"
            />
          </label>
          <button type="submit" class="btn btn--small btn--primary" [disabled]="!canSave() || busy()" i18n="@@admin.currency.save">Salva la valuta</button>
          <button type="button" class="btn btn--small btn--ghost" (click)="open.set(false)" i18n="@@common.cancel">Annulla</button>
        </div>
        @if (error()) {
          <p class="banner banner--danger" role="alert">{{ error() }}</p>
        }
      </form>
    }
  `,
})
export class GroupCurrency {
  readonly group = input.required<AdminGroup>();
  readonly client = input.required<ApiClient>();
  readonly disabled = input(false);
  /** La valuta è stata cambiata: la pagina ricarica l'elenco dei gruppi. */
  readonly changed = output<void>();

  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly open = signal(false);
  protected readonly text = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  /** Codice ISO di tre lettere, o null. */
  protected readonly code = computed(() => normalizeCurrency(this.text()));
  protected readonly canSave = computed(() => this.code() !== null && this.code() !== this.group().currency);

  protected toggle(): void {
    this.text.set(this.group().currency);
    this.error.set('');
    this.open.update((o) => !o);
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    const currency = this.code();
    if (!currency || !this.canSave()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const g = this.group();
      await unwrap(this.client().PUT('/api/admin/groups/{id}', { params: { path: { id: g.id } }, body: { currency } }));
      this.open.set(false);
      this.toasts.show(
        $localize`:@@admin.currency.changed:Valuta di «${g.name}:group:» cambiata in ${currency}:currency:. Gli importi non sono stati convertiti.`,
        'success',
      );
      this.changed.emit();
    } catch (err) {
      // Es. 409: la valuta è già usata come valuta originale di qualche movimento del gruppo.
      this.error.set(messageOf(err));
    } finally {
      this.busy.set(false);
    }
  }
}
