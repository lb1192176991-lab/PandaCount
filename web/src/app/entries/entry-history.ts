import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { type AuditEvent, GroupApi, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { describeHistoryEvent, isRevertable, revertPrompt } from '../core/audit/revert';
import { GroupSession } from '../core/group/session';
import { Confirm, Toasts } from '../core/ui/ui';
import { EventItem } from '../shared/event-item';
import { Icon } from '../shared/icon';

/**
 * Cronologia di un movimento, dalla modifica più recente. Su ogni voce «Torna a com'era prima»: riporta il
 * movimento allo stato precedente a quella modifica (lo storico non si riscrive: nasce una modifica nuova).
 */
@Component({
  selector: 'app-entry-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EventItem, Icon],
  template: `
    <h2 class="card__title" i18n="@@entries.history.title">Storico delle modifiche</h2>
    @if (saved()) {
      <p class="muted small" i18n="@@entries.history.savedOnly">Senza rete si vedono solo le modifiche salvate su questo dispositivo.</p>
    }
    @if (rows().length) {
      <ol class="events">
        @for (r of rows(); track r.view.id) {
          <li>
            <app-event-item [event]="r.view" [linkEntries]="false" />
            @if (r.revertable && !session.readOnly()) {
              <div class="event-actions">
                <button
                  type="button"
                  class="btn btn--small btn--ghost"
                  [disabled]="busy() || offline() || saved()"
                  (click)="revert(r.event)"
                  i18n="@@entries.history.revert"
                >
                  <app-icon name="restore" /> Torna a com'era prima
                </button>
              </div>
            }
          </li>
        }
      </ol>
    } @else {
      <p class="muted" i18n="@@entries.history.empty">Nessuna modifica registrata.</p>
    }
  `,
  host: { class: 'card' },
})
export class EntryHistory {
  /** Eventi del movimento in ordine di tempo (come GET /api/entries/{id}/history). */
  readonly events = input.required<AuditEvent[]>();
  /** Gli eventi vengono dal dispositivo (manca la rete): non si annulla. Il perché lo dice già il dettaglio, accanto a Modifica/Elimina. */
  readonly saved = input(false);

  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly confirm = inject(Confirm);
  private readonly toasts = inject(Toasts);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly busy = signal(false);

  protected readonly rows = computed(() =>
    this.events()
      .map((event) => ({ event, view: describeHistoryEvent(event, this.session.currency()), revertable: isRevertable(event) }))
      .reverse(),
  );

  protected async revert(ev: AuditEvent): Promise<void> {
    if (!(await this.confirm.ask(revertPrompt(ev)))) return;
    this.busy.set(true);
    try {
      const result = await unwrap(this.api.client.POST('/api/audit/{eventId}/revert', { params: { path: { eventId: ev.id } } }));
      // Il dettaglio si ricarica da solo (ascolta session.version).
      this.session.changed();
      this.toasts.show(
        result.entriesDeleted
          ? $localize`:@@entries.history.revertedDeleted:Modifica annullata: il movimento è stato eliminato.`
          : $localize`:@@entries.history.reverted:Il movimento è tornato com'era prima.`,
        'success',
      );
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
