import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { type AuditEvent, GroupApi, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import type { EventView } from '../core/audit/audit';
import { type AuditFilters, actionFilters, auditQuery, entityFilters, filterAudit } from '../core/audit/audit-filters';
import { Exports } from '../core/http/exports';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { describeHistoryEvent, isRevertable, revertPrompt, revertSummary } from '../core/audit/revert';
import { GroupSession } from '../core/group/session';
import { News, newsCountText } from '../core/audit/news';
import { type SeenMarker, countNews, isAfter, unseenEvents } from '../core/audit/unseen';
import { Confirm, offlineHintText, Toasts, inputValue } from '../core/ui/ui';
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
  /** Fatto da altri dopo l'ultima visita: «Nuovo». */
  fresh: boolean;
  /** Già visto all'ultima visita (non dopo il segno). */
  seen: boolean;
}

@Component({
  selector: 'app-activity',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EventItem, Icon],
  template: `
    <div class="page__head">
      <h1 class="page__title" i18n="@@activity.title">Attività</h1>
      <p class="muted" i18n="@@activity.intro">Tutte le modifiche del gruppo, dalla più recente.</p>
    </div>

    <div class="chips" role="radiogroup" aria-label="Mostra" i18n-aria-label="@@activity.filter.entity.ariaLabel">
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
        <span i18n="@@activity.filters.toggle">Filtri</span>
        @if (activeFilters()) {
          <span class="badge badge--primary">{{ activeFilters() }}</span>
        }
      </button>
    </div>

    @if (filtersOpen()) {
      <section id="filtri-attivita" class="card filters" aria-label="Filtri" i18n-aria-label="@@activity.filters.ariaLabel">
        <label class="field">
          <span class="field__label" i18n="@@activity.filters.action">Azione</span>
          <select class="input" [value]="action()" (change)="setAction(value($event))">
            @for (a of actions; track a.value) {
              <option [value]="a.value">{{ a.label }}</option>
            }
          </select>
        </label>
        <label class="field">
          <span class="field__label" i18n="@@activity.filters.actor">Fatta da</span>
          <select class="input" [value]="actorMemberId()" (change)="actorMemberId.set(value($event))">
            <option value="" i18n="@@activity.filters.anyone">Chiunque</option>
            @for (m of session.members(); track m.id) {
              <option [value]="m.id">{{ m.name }}</option>
            }
          </select>
        </label>
        <label class="field">
          <span class="field__label" i18n="@@activity.filters.from">Dal</span>
          <input class="input" type="date" [value]="from()" (change)="from.set(value($event))" />
        </label>
        <label class="field">
          <span class="field__label" i18n="@@activity.filters.to">Al</span>
          <input class="input" type="date" [value]="to()" (change)="to.set(value($event))" />
        </label>
        <button type="button" class="btn btn--ghost btn--small" (click)="resetFilters()" i18n="@@activity.filters.reset">Azzera filtri</button>
      </section>
    }

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load(true)" i18n="@@activity.retry">Riprova</button>
      </div>
    }

    @if (freshCount(); as n) {
      <p class="muted small news-note">{{ freshText(n) }}</p>
    }

    @if (saved()) {
      <p class="muted small" role="note" i18n="@@activity.savedNote">Senza rete si vedono le attività salvate su questo dispositivo (le più recenti).</p>
    }

    <ol class="card events">
      @for (r of rows(); track r.key; let i = $index) {
        <li [class.is-fresh]="r.fresh">
          @if (i === seenFrom()) {
            <p class="events__seen" i18n="Divisore tra le novità e gli eventi già visti@@activity.news.seen">Già visti</p>
          }
          <app-event-item [event]="r.event" [fresh]="r.fresh" />
          @if (r.revert && !session.readOnly()) {
            <div class="event-actions">
              <button
                type="button"
                class="btn btn--small btn--ghost"
                [attr.aria-label]="revertLabel(r.event.actor, r.event.summary, r.event.subject)"
                [disabled]="busy() || offline() || saved()"
                (click)="revert(r.revert)"
                i18n="@@activity.revert"
              >
                <app-icon name="restore" /> Annulla
              </button>
            </div>
          }
          @if (r.collapsed; as list) {
            <details class="collapsed">
              <summary i18n="@@activity.collapsed.show">{list.length, plural, =1 {Mostra il movimento} other {Mostra i {{ list.length }} movimenti}}</summary>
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
          <li class="muted" i18n="@@activity.empty">Nessuna attività.</li>
        }
      }
    </ol>

    @if (offline() && !session.readOnly() && rows().length) {
      <p class="muted small" role="note">{{ offlineHint }}</p>
    }

    @if (hasMore()) {
      <button type="button" class="btn btn--ghost btn--block" [disabled]="loading()" (click)="load(false)" i18n="@@activity.loadMore">
        {loading(), select, true {Caricamento…} other {Carica altre}}
      </button>
    }

    <section class="card stack">
      <h2 class="card__title" i18n="@@activity.export.title">Esporta lo storico</h2>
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

  // Etichette con nomi dentro: i18n-aria-label con interpolazione non viene applicato (Angular 22), quindi $localize.
  protected revertLabel(actor: string, summary: string, subject: string): string {
    return $localize`:Azione da annullare (chi, che cosa, oggetto)@@activity.revert.ariaLabel:Annulla: ${actor}:actor: ${summary}:summary: ${subject}:subject:`;
  }

  protected readonly offlineHint = offlineHintText();
  protected readonly actions = actionFilters();
  private readonly store = inject(OfflineStore);
  protected readonly offline = inject(Connectivity).offline;
  private readonly api = inject(GroupApi);
  protected readonly exports = inject(Exports);
  protected readonly filters = entityFilters();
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
  /** Gruppo delle attività mostrate. */
  private readonly shownFor = signal('');
  protected readonly error = this.loader.error;
  /** Le attività mostrate vengono dal dispositivo (manca la rete). */
  protected readonly saved = this.loader.fromDevice;
  private page = 1;

  private readonly news = inject(News);
  /** Ultimo evento visto quando si è entrati nella pagina, per gruppo: le novità restano segnate per tutta la visita. */
  private readonly visitStart = new Map<string, SeenMarker | null>();
  private readonly since = signal<SeenMarker | null>(null);
  private readonly freshIds = computed(() => new Set(unseenEvents(this.events(), this.since(), this.session.memberId()).map((ev) => ev.id)));

  protected readonly hasMore = computed(() => this.events().length < this.total());
  protected readonly rows = computed<Row[]>(() => {
    const currency = this.session.currency();
    const since = this.since();
    const fresh = this.freshIds();
    const rows: Row[] = [];
    for (const ev of this.events()) {
      const view = describeHistoryEvent(ev, currency);
      const revert = isRevertable(ev) ? ev : null;
      const last = rows[rows.length - 1];
      const isImportedEntry = ev.action === 'imported' && ev.entityType === 'entry';
      const status = { fresh: fresh.has(ev.id), seen: since !== null && !isAfter(ev, since) };
      if (isImportedEntry && last?.collapsed) {
        last.fresh ||= status.fresh;
        last.collapsed.push(view);
        // Qui i movimenti raccolti sono sempre almeno due.
        const count = last.collapsed.length;
        last.event = { ...last.event, summary: $localize`:@@activity.importedMany:ha importato ${count}:count: movimenti`, details: [] };
      } else if (isImportedEntry) {
        rows.push({
          key: `i${ev.id}`,
          event: { ...view, summary: $localize`:@@activity.importedOne:ha importato 1 movimento`, subject: '', entryId: null, details: [] },
          revert: null,
          collapsed: [view],
          ...status,
        });
      } else {
        rows.push({ key: `e${ev.id}`, event: view, revert, ...status });
      }
    }
    return rows;
  });
  /** Novità contate come il badge della navigazione (un'importazione conta una volta). */
  protected readonly freshCount = computed(() => countNews(this.events().filter((ev) => this.freshIds().has(ev.id))));
  /** Riga prima della quale va il divisore «Già visti»: la prima già vista, se sopra ci sono novità (-1: nessun divisore). */
  protected readonly seenFrom = computed(() => {
    const rows = this.rows();
    const first = rows.findIndex((r) => r.seen);
    return first > 0 && rows.slice(0, first).some((r) => r.fresh) ? first : -1;
  });

  constructor() {
    effect(() => {
      this.query();
      this.session.version();
      this.session.group();
      untracked(() => void this.load(true));
    });
    // Aprire Attività segna come visto tutto, ma le novità restano evidenziate finché si resta nella pagina.
    effect(() => {
      const groupId = this.session.group()?.groupId;
      const unfiltered = !this.filter() && !this.activeFilters() && this.shownFor() === groupId;
      const latest = unfiltered ? this.events()[0] : null;
      this.news.count();
      untracked(() => {
        if (!groupId) return;
        if (!this.visitStart.has(groupId)) this.visitStart.set(groupId, this.news.markerFor(groupId));
        this.since.set(this.visitStart.get(groupId) ?? null);
        this.news.markSeen(latest);
      });
    });
  }

  protected freshText(n: number): string {
    const count = newsCountText(n, false);
    return $localize`:@@activity.news.note:Dall'ultima visita: ${count}:count: (con l'etichetta «Nuovo»).`;
  }

  load(reset: boolean): Promise<void> {
    if (reset) this.page = 1;
    const groupId = this.session.group()?.groupId ?? '';
    const filter = this.query();
    const show = (events: AuditEvent[], total: number, loaded = true) => {
      this.shownFor.set(loaded ? groupId : '');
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
    this.action.set(this.actions.find((a) => a.value === value)?.value ?? '');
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
