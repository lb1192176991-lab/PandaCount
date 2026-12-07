import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { type AuditEvent, GroupApi, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import type { EventView } from '../core/audit/audit';
import { ACTION_FILTERS, type AuditFilters, auditQuery, filterAudit } from '../core/audit/audit-filters';
import { Exports } from '../core/http/exports';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { describeHistoryEvent, isRevertable, revertPrompt, revertSummary } from '../core/audit/revert';
import { GroupSession } from '../core/group/session';
import { Confirm, OFFLINE_HINT, Toasts, inputValue } from '../core/ui/ui';
import { EventItem } from '../shared/event-item';
import { Icon } from '../shared/icon';

const PAGE_SIZE = 50;
type Filter = AuditFilters['entityType'];

interface Row {
  key: string;
  event: EventView;
  /** Evento da annullare con «Annulla» (null: non annullabile). */
  revert: AuditEvent | null;
  /** Movimenti importati consecutivi raccolti in una riga sola. */
  collapsed?: EventView[];
}

@Component({
  selector: 'app-activity',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EventItem, Icon],
  template: `
    <div class="page__head">
      <h1 class="page__title">Attività</h1>
      <p class="muted">Tutte le modifiche del gruppo, dalla più recente.</p>
    </div>

    <div class="chips" role="radiogroup" aria-label="Mostra">
      @for (f of filters; track f.value) {
        <button type="button" role="radio" class="chip" [attr.aria-checked]="filter() === f.value" (click)="filter.set(f.value)">{{ f.label }}</button>
      }
    </div>

    <div class="toolbar">
      <button
        type="button"
        class="btn btn--ghost btn--icon-text"
        [attr.aria-expanded]="filtersOpen()"
        aria-controls="filtri-attivita"
        (click)="filtersOpen.set(!filtersOpen())"
      >
        <app-icon name="filter" />
        <span>Filtri</span>
        @if (activeFilters()) {
          <span class="badge badge--primary">{{ activeFilters() }}</span>
        }
      </button>
    </div>

    @if (filtersOpen()) {
      <section id="filtri-attivita" class="card filters" aria-label="Filtri">
        <label class="field">
          <span class="field__label">Azione</span>
          <select class="input" [value]="action()" (change)="setAction(value($event))">
            @for (a of actions; track a.value) {
              <option [value]="a.value">{{ a.label }}</option>
            }
          </select>
        </label>
        <label class="field">
          <span class="field__label">Fatta da</span>
          <select class="input" [value]="actorMemberId()" (change)="actorMemberId.set(value($event))">
            <option value="">Chiunque</option>
            @for (m of session.members(); track m.id) {
              <option [value]="m.id">{{ m.name }}</option>
            }
          </select>
        </label>
        <label class="field">
          <span class="field__label">Dal</span>
          <input class="input" type="date" [value]="from()" (change)="from.set(value($event))" />
        </label>
        <label class="field">
          <span class="field__label">Al</span>
          <input class="input" type="date" [value]="to()" (change)="to.set(value($event))" />
        </label>
        <button type="button" class="btn btn--ghost btn--small" (click)="resetFilters()">Azzera filtri</button>
      </section>
    }

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load(true)">Riprova</button>
      </div>
    }

    @if (saved()) {
      <p class="muted small" role="note">Senza rete si vedono le attività salvate su questo dispositivo (le più recenti).</p>
    }

    <ol class="card events">
      @for (r of rows(); track r.key) {
        <li>
          <app-event-item [event]="r.event" />
          @if (r.revert && !session.readOnly()) {
            <div class="event-actions">
              <button
                type="button"
                class="btn btn--small btn--ghost"
                [attr.aria-label]="'Annulla: ' + r.event.actor + ' ' + r.event.summary + ' ' + r.event.subject"
                [disabled]="busy() || offline() || saved()"
                (click)="revert(r.revert)"
              >
                <app-icon name="restore" /> Annulla
              </button>
            </div>
          }
          @if (r.collapsed; as list) {
            <details class="collapsed">
              <summary>{{ list.length === 1 ? 'Mostra il movimento' : 'Mostra i ' + list.length + ' movimenti' }}</summary>
              <ol class="events events--nested">
                @for (c of list; track c.id) {
                  <li><app-event-item [event]="c" /></li>
                }
              </ol>
            </details>
          }
        </li>
      } @empty {
        @if (loaded()) {
          <li class="muted">Nessuna attività.</li>
        }
      }
    </ol>

    @if (offline() && !session.readOnly() && rows().length) {
      <p class="muted small" role="note">{{ offlineHint }}</p>
    }

    @if (hasMore()) {
      <button type="button" class="btn btn--ghost btn--block" [disabled]="loading()" (click)="load(false)">
        {{ loading() ? 'Caricamento…' : 'Carica altre' }}
      </button>
    }

    <section class="card stack">
      <h2 class="card__title">Esporta lo storico</h2>
      <div class="row">
        <button type="button" class="btn btn--ghost" [disabled]="!!exports.busy() || offline()" (click)="exports.download('audit.json')"><app-icon name="download" /> JSON</button>
        <button type="button" class="btn btn--ghost" [disabled]="!!exports.busy() || offline()" (click)="exports.download('audit.csv')"><app-icon name="download" /> CSV</button>
      </div>
    </section>
  `,
})
export class ActivityPage {
  protected readonly session = inject(GroupSession);
  private readonly confirm = inject(Confirm);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly offlineHint = OFFLINE_HINT;
  protected readonly actions = ACTION_FILTERS;
  private readonly store = inject(OfflineStore);
  protected readonly offline = inject(Connectivity).offline;
  private readonly api = inject(GroupApi);
  protected readonly exports = inject(Exports);
  protected readonly filters: { value: Filter; label: string }[] = [
    { value: '', label: 'Tutto' },
    { value: 'entry', label: 'Movimenti' },
    { value: 'member', label: 'Membri' },
    { value: 'import', label: 'Importazioni' },
  ];
  protected readonly filter = signal<Filter>('');
  protected readonly filtersOpen = signal(false);
  protected readonly action = signal<AuditFilters['action']>('');
  protected readonly actorMemberId = signal('');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly activeFilters = computed(() => [this.action(), this.actorMemberId(), this.from(), this.to()].filter(Boolean).length);
  private readonly query = computed<AuditFilters>(() => ({
    entityType: this.filter(),
    action: this.action(),
    actorMemberId: this.actorMemberId(),
    from: this.from(),
    to: this.to(),
  }));
  protected readonly busy = signal(false);
  private readonly events = signal<AuditEvent[]>([]);
  private readonly total = signal(0);
  private readonly loader = new OfflineFirst();
  protected readonly loading = this.loader.loading;
  protected readonly loaded = signal(false);
  protected readonly error = this.loader.error;
  /** Le attività mostrate vengono dal dispositivo (manca la rete). */
  protected readonly saved = this.loader.fromDevice;
  private page = 1;

  protected readonly hasMore = computed(() => this.events().length < this.total());
  protected readonly rows = computed<Row[]>(() => {
    const currency = this.session.currency();
    const rows: Row[] = [];
    for (const ev of this.events()) {
      const view = describeHistoryEvent(ev, currency);
      const revert = isRevertable(ev) ? ev : null;
      const last = rows[rows.length - 1];
      const isImportedEntry = ev.action === 'imported' && ev.entityType === 'entry';
      if (isImportedEntry && last?.collapsed) {
        last.collapsed.push(view);
        last.event = { ...last.event, summary: `ha importato ${last.collapsed.length} movimenti`, details: [] };
      } else if (isImportedEntry) {
        rows.push({
          key: `i${ev.id}`,
          event: { ...view, summary: 'ha importato 1 movimento', subject: '', entryId: null, details: [] },
          revert: null,
          collapsed: [view],
        });
      } else {
        rows.push({ key: `e${ev.id}`, event: view, revert });
      }
    }
    return rows;
  });

  constructor() {
    effect(() => {
      this.query();
      this.session.version();
      this.session.group();
      untracked(() => void this.load(true));
    });
  }

  load(reset: boolean): Promise<void> {
    if (reset) this.page = 1;
    const groupId = this.session.group()?.groupId ?? '';
    const filter = this.query();
    const show = (events: AuditEvent[], total: number, loaded = true) => {
      this.events.set(events);
      this.total.set(total);
      this.loaded.set(loaded);
    };
    // Prima le attività salvate sul dispositivo (all'apertura e al cambio di gruppo), poi la rete le aggiorna.
    // Senza rete: attività dell'ultima sincronizzazione, con il filtro applicato sul dispositivo.
    return this.loader.load({
      key: groupId,
      preview: reset,
      remote: () =>
        unwrap(
          this.api.client.GET('/api/audit', {
            params: { query: { ...auditQuery(filter), page: this.page, pageSize: PAGE_SIZE } },
          }),
        ),
      saved: () => this.store.group(groupId),
      showRemote: (result) => {
        show(reset ? result.items : [...this.events(), ...result.items], result.totalCount);
        this.page += 1;
      },
      showSaved: (saved) => {
        const events = filterAudit(saved.audit, filter);
        show(events, events.length);
      },
      clear: () => show([], 0, false),
    });
  }

  protected setAction(value: string): void {
    this.action.set(ACTION_FILTERS.find((a) => a.value === value)?.value ?? '');
  }

  protected resetFilters(): void {
    this.action.set('');
    this.actorMemberId.set('');
    this.from.set('');
    this.to.set('');
  }

  /** «Annulla»: riporta movimento, membro o import a com'era prima di quell'evento (con conferma). */
  protected async revert(ev: AuditEvent): Promise<void> {
    if (!(await this.confirm.ask(revertPrompt(ev)))) return;
    this.busy.set(true);
    try {
      const result = await unwrap(this.api.client.POST('/api/audit/{eventId}/revert', { params: { path: { eventId: ev.id } } }));
      this.toasts.show(revertSummary(result), 'success');
      // Annullando un import o una modifica a un membro cambiano anche i membri del gruppo.
      if (ev.entityType !== 'entry') await this.session.refresh().catch(() => undefined);
      this.session.changed();
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
