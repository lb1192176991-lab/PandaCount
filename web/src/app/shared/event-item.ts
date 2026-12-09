import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { EventView } from '../core/audit/audit';
import { Icon } from './icon';
import { DateTimePipe } from './pipes';

/** Un evento dello storico, con il confronto prima/dopo delle modifiche. */
@Component({
  selector: 'app-event-item',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, RouterLink, DateTimePipe],
  template: `
    @let e = event();
    <span class="event__icon" [class]="'event__icon event__icon--' + e.icon"><app-icon [name]="e.icon" /></span>
    <div class="event__body">
      <p class="event__line">
        @if (fresh()) {
          <span class="badge news-new" i18n="Evento arrivato dopo l'ultima visita@@shared.event.new">Nuovo</span>&ngsp;
        }
        <strong>{{ e.actor }}</strong>
        @if (e.verified) {
          <span
            class="badge badge--verified"
            title="Fatto da un dispositivo che ha la chiave di questo nome protetto"
            i18n-title="@@shared.event.verified.title"
            i18n="@@shared.event.verified"
          >
            <app-icon name="check" /> verificato
          </span>
        }
        {{ e.summary }}
        @if (e.subject) {
          @if (e.entryId && linkEntries()) {
            <a class="event__subject" [routerLink]="['/movimenti', e.entryId]">«{{ e.subject }}»</a>
          } @else {
            <span class="event__subject">«{{ e.subject }}»</span>
          }
        }
      </p>
      <p class="event__time">
        <time [attr.datetime]="e.createdAt">{{ e.createdAt | dateTime }}</time>
        @for (d of e.details; track $index) {
          · {{ d }}
        }
      </p>
      @if (e.changes.length) {
        <table class="diff">
          <caption class="visually-hidden" i18n="@@shared.event.changes">Modifiche</caption>
          <thead class="visually-hidden">
            <tr>
              <th scope="col" i18n="@@shared.event.field">Campo</th>
              <th scope="col" i18n="@@shared.event.before">Prima</th>
              <th scope="col" i18n="@@shared.event.after">Dopo</th>
            </tr>
          </thead>
          <tbody>
            @for (c of e.changes; track c.label) {
              <tr>
                <th scope="row" class="diff__label">{{ c.label }}</th>
                <td class="diff__before"><del>{{ c.before || '—' }}</del></td>
                <td class="diff__after"><ins>{{ c.after || '—' }}</ins></td>
              </tr>
            }
          </tbody>
        </table>
      }
    </div>
  `,
  host: { class: 'event' },
})
export class EventItem {
  readonly event = input.required<EventView>();
  readonly linkEntries = input(true);
  /** Evento fatto da altri dopo l'ultima visita (pagina Attività). */
  readonly fresh = input(false);
}
