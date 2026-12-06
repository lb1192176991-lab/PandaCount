import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { type AuditEvent, GroupApi, isNetworkError, unwrap } from '../core/api';
import { Connectivity } from '../core/connectivity';
import { type EventView, describeEvent } from '../core/audit';
import { Exports } from '../core/exports';
import { OfflineStore } from '../core/offline-store';
import { GroupSession } from '../core/session';
import { EventItem } from '../shared/event-item';
import { Icon } from '../shared/icon';

const PAGE_SIZE = 50;
type Filter = '' | 'entry' | 'member' | 'import';

interface Row {
  key: string;
  event: EventView;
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
  private readonly session = inject(GroupSession);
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
  private readonly events = signal<AuditEvent[]>([]);
  private readonly total = signal(0);
  protected readonly loading = signal(false);
  protected readonly loaded = signal(false);
  protected readonly error = signal('');
  /** Le attività mostrate vengono dal dispositivo (manca la rete). */
  protected readonly saved = signal(false);
  /** Gruppo a cui appartengono le attività mostrate. */
  private shownFor: string | null = null;
  private page = 1;
  private request = 0;

  protected readonly hasMore = computed(() => this.events().length < this.total());
  protected readonly rows = computed<Row[]>(() => {
    const currency = this.session.currency();
    const rows: Row[] = [];
    for (const ev of this.events()) {
      const view = describeEvent(ev, currency);
      const last = rows[rows.length - 1];
      const isImportedEntry = ev.action === 'imported' && ev.entityType === 'entry';
      if (isImportedEntry && last?.collapsed) {
        last.collapsed.push(view);
        last.event = { ...last.event, summary: `ha importato ${last.collapsed.length} movimenti`, details: [] };
      } else if (isImportedEntry) {
        rows.push({ key: `i${ev.id}`, event: { ...view, summary: 'ha importato 1 movimento', subject: '', entryId: null, details: [] }, collapsed: [view] });
      } else {
        rows.push({ key: `e${ev.id}`, event: view });
      }
    }
    return rows;
  });

  constructor() {
    effect(() => {
      this.filter();
      this.session.version();
      this.session.group();
      untracked(() => void this.load(true));
    });
  }

  async load(reset: boolean): Promise<void> {
    const id = ++this.request;
    if (reset) this.page = 1;
    this.loading.set(true);
    this.error.set('');
    const groupId = this.session.group()?.groupId ?? '';
    const filter = this.filter();
    // Prima le attività salvate sul dispositivo (all'apertura e al cambio di gruppo), poi la rete le aggiorna.
    if (reset && this.shownFor !== groupId) void this.showSaved(id, groupId, filter, false);
    try {
      const result = await unwrap(
        this.api.client.GET('/api/audit', {
          params: { query: { entityType: this.filter() || undefined, page: this.page, pageSize: PAGE_SIZE } },
        }),
      );
      if (id !== this.request) return;
      this.events.set(reset ? result.items : [...this.events(), ...result.items]);
      this.total.set(result.totalCount);
      this.page += 1;
      this.loaded.set(true);
      this.saved.set(false);
      this.shownFor = groupId;
    } catch (e) {
      if (id !== this.request) return;
      if (isNetworkError(e) && (await this.showSaved(id, groupId, filter, true))) return;
      if (id !== this.request) return;
      if (this.shownFor !== groupId) {
        this.events.set([]);
        this.total.set(0);
        this.loaded.set(false);
      }
      this.error.set(e instanceof Error ? e.message : 'Errore.');
    } finally {
      if (id === this.request) this.loading.set(false);
    }
  }

  /** Attività dell'ultima sincronizzazione, con il filtro applicato sul dispositivo. */
  private async showSaved(id: number, groupId: string, filter: Filter, fallback: boolean): Promise<boolean> {
    const saved = await this.store.group(groupId);
    if (!saved || id !== this.request) return false;
    if (!fallback && this.shownFor === groupId) return false;
    const events = filter ? saved.audit.filter((ev) => ev.entityType === filter) : saved.audit;
    this.events.set(events);
    this.total.set(events.length);
    this.loaded.set(true);
    this.saved.set(fallback);
    this.shownFor = groupId;
    return true;
  }
}
