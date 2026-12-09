import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { Toasts, copyText } from '../core/ui/ui';
import { Icon } from './icon';

function copiedText(): string {
  return $localize`:@@shared.copyLink.copied:Link copiato.`;
}

function failedText(): string {
  return $localize`:@@shared.copyLink.failed:Copia non riuscita: seleziona il link e copialo a mano.`;
}

/**
 * Copia un link (o un altro testo, es. un IBAN) negli appunti e lo dice con un messaggio; se il browser non lo
 * permette invita a copiarlo a mano.
 */
export async function copyLink(toasts: Toasts, url: string, copied = copiedText(), failed = failedText()): Promise<void> {
  if (await copyText(url)) toasts.show(copied, 'success');
  else toasts.show(failed, 'error');
}

/**
 * Link da copiare (link di un gruppo, link personale): campo in sola lettura che si seleziona tutto al focus,
 * e sotto il pulsante «Copia» seguito dagli altri pulsanti passati come contenuto. L'etichetta del campo è lo
 * span con classe `field__label` (visibile) o `visually-hidden` passato come contenuto: i testi restano nel
 * template di chi lo usa.
 */
@Component({
  selector: 'app-copy-link',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: { class: 'stack' },
  template: `
    <label class="field">
      <ng-content select=".field__label, .visually-hidden" />
      <input class="input input--mono" readonly [value]="url()" (focus)="select($event)" [attr.data-testid]="testId()" />
    </label>
    <div class="row">
      <button type="button" class="btn btn--primary" (click)="copy()" i18n="@@shared.copyLink.copy"><app-icon name="copy" /> Copia</button>
      <ng-content />
    </div>
  `,
})
export class CopyLink {
  readonly url = input.required<string>();
  /** data-testid del campo (lo usano i test end-to-end per leggere il link). */
  readonly testId = input<string | null>(null);
  /** Messaggio dopo la copia riuscita. */
  readonly copied = input(copiedText());

  private readonly toasts = inject(Toasts);

  copy(): Promise<void> {
    return copyLink(this.toasts, this.url(), this.copied());
  }

  protected select(e: Event): void {
    (e.target as HTMLInputElement).select();
  }
}
