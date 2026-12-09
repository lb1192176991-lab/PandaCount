import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Outbox } from '../core/offline/outbox';
import { Icon } from './icon';

/**
 * Riga sotto l'intestazione con i movimenti del gruppo scritti senza rete e non ancora inviati: quanti sono,
 * che non sono ancora nei saldi, e se qualcuno è stato rifiutato. Iniettando Outbox avvia anche l'invio
 * automatico finché si è dentro un gruppo.
 */
@Component({
  selector: 'app-outbox-status',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  template: `
    @if (failed(); as n) {
      <div id="outbox-banner" class="banner banner--danger outbox-banner" role="status">
        <app-icon name="alert" />
        <span i18n="@@shared.outbox.failed">
          {n, plural, =1 {<strong>1 movimento non inviato</strong>: va corretto o scartato.} other {<strong>{{ n }} movimenti non inviati</strong>: vanno corretti o scartati.}}
        </span>
        <a class="btn btn--small btn--ghost" routerLink="/movimenti" i18n="@@shared.outbox.show">Vedi</a>
      </div>
    } @else if (waiting(); as n) {
      <div id="outbox-banner" class="banner banner--info outbox-banner" role="status">
        <app-icon name="refresh" />
        <span i18n="@@shared.outbox.waiting">
          {n, plural, =1 {<strong>1 movimento da inviare</strong>: parte da solo quando c'è la rete, non è ancora nei saldi.} other {<strong>{{ n }} movimenti da inviare</strong>: partono da soli quando c'è la rete, non sono ancora nei saldi.}}
        </span>
        <a class="btn btn--small btn--ghost" routerLink="/movimenti" i18n="@@shared.outbox.show">Vedi</a>
      </div>
    }
  `,
})
export class OutboxStatus {
  private readonly outbox = inject(Outbox);
  protected readonly failed = computed(() => this.outbox.active().filter((i) => i.status === 'failed').length);
  protected readonly waiting = computed(() => this.outbox.active().length);
}
