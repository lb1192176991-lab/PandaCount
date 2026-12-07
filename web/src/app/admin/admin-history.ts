import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { type AdminGroup, type ApiClient, ApiError, type AuditEvent, unwrap } from '../core/http/api';
import { formatDateTime } from '../core/domain/format';
import { ACTION_FILTERS } from '../core/audit/audit-filters';
import { type RevertResult, describeHistoryEvent, isRevertable, revertCounts, revertPrompt, revertSummary } from '../core/audit/revert';
import { Confirm, Toasts, inputValue } from '../core/ui/ui';
import { EventItem } from '../shared/event-item';
import { Icon } from '../shared/icon';

const PAGE_SIZE = 20;

type EntityFilter = '' | AuditEvent['entityType'];

/** Istante a cui riportare il gruppo: il valore esatto per l'API e come mostrarlo. */
interface Target {
  iso: string;
  label: string;
}

/**
 * «Storico» di un gruppo nell'amministrazione: elenco paginato degli eventi, «Annulla» per evento e
 * «Riporta il gruppo a una data» con anteprima (dryRun) prima della conferma.
 * Usa il client dell'amministrazione ricevuto dal genitore: il token admin resta solo in memoria, lì.
 */
@Component({
  selector: 'app-admin-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EventItem, Icon],
  template: `
    <button type="button" class="btn btn--small btn--ghost admin-history__toggle" [attr.aria-expanded]="open()" [disabled]="busy()" (click)="toggle()">
      <app-icon name="clock" /> Storico
    </button>
    @if (open()) {
      <div class="admin-history stack">
        <h3 class="card__title">Storico di «{{ group().name }}»</h3>
        @if (error()) {
          <p class="banner banner--danger" role="alert">{{ error() }}</p>
        }

        <section class="revert-to stack" aria-labelledby="revert-to-title">
          <h4 id="revert-to-title" class="card__title">Riporta il gruppo a una data</h4>
          <p class="muted small">
            Movimenti e membri tornano com'erano in quel momento: le modifiche successive vengono annullate, quello che è stato
            aggiunto dopo viene eliminato (i movimenti restano ripristinabili). Nome del gruppo, link e nomi protetti non cambiano.
            Prima di confermare vedi l'anteprima.
          </p>
          <form class="inline-form inline-form--tight" (submit)="previewFromInput($event)">
            <label class="field field--grow">
              <span class="field__label">Data e ora</span>
              <input class="input" type="datetime-local" step="1" [value]="when()" (input)="when.set(value($event))" />
            </label>
            <button type="submit" class="btn btn--small btn--primary" [disabled]="!when() || busy()">Anteprima</button>
          </form>
          @if (preview(); as p) {
            <div class="stack" role="status" data-testid="revert-preview">
              <p>
                <strong>Riportando il gruppo a {{ p.target.label }}:</strong>
              </p>
              @if (p.counts.length) {
                <ul class="revert-preview__counts">
                  @for (c of p.counts; track c) {
                    <li>{{ c }}</li>
                  }
                </ul>
              } @else {
                <p>Non cambierebbe nulla: da quel momento movimenti e membri non sono stati toccati.</p>
              }
              @if (p.result.skipped.length) {
                <p>Resterebbero come sono:</p>
                <ul class="revert-preview__counts revert-preview__skipped">
                  @for (s of p.result.skipped; track s.entityId) {
                    <li>«{{ s.label }}»: {{ s.reason }}</li>
                  }
                </ul>
              }
              <div class="row">
                @if (p.counts.length) {
                  <button type="button" class="btn btn--small btn--danger" [disabled]="busy()" (click)="apply(p.target)">
                    Riporta il gruppo a questa data
                  </button>
                }
                <button type="button" class="btn btn--small btn--ghost" (click)="preview.set(null)">Chiudi l'anteprima</button>
              </div>
            </div>
          }
        </section>

        <div class="filters">
          <label class="field">
            <span class="field__label">Mostra</span>
            <select class="input" [value]="entityType()" (change)="setEntityType(value($event))">
              @for (t of entityTypes; track t.value) {
                <option [value]="t.value">{{ t.label }}</option>
              }
            </select>
          </label>
          <label class="field">
            <span class="field__label">Azione</span>
            <select class="input" [value]="action()" (change)="setAction(value($event))">
              @for (a of actions; track a.value) {
                <option [value]="a.value">{{ a.label }}</option>
              }
            </select>
          </label>
        </div>

        <ol class="events">
          @for (r of rows(); track r.view.id) {
            <li>
              <app-event-item [event]="r.view" [linkEntries]="false" />
              <div class="event-actions">
                @if (r.revertable) {
                  <button
                    type="button"
                    class="btn btn--small btn--ghost"
                    [attr.aria-label]="'Annulla: ' + r.view.actor + ' ' + r.view.summary + ' ' + r.view.subject"
                    [disabled]="busy()"
                    (click)="revert(r.event)"
                  >
                    <app-icon name="restore" /> Annulla
                  </button>
                }
                <button type="button" class="btn btn--small btn--ghost" [disabled]="busy()" (click)="previewAfter(r.event)">
                  <app-icon name="clock" /> Riporta il gruppo a qui
                </button>
              </div>
            </li>
          } @empty {
            @if (loaded()) {
              <li class="muted">Nessun evento.</li>
            }
          }
        </ol>
        @if (hasMore()) {
          <button type="button" class="btn btn--ghost btn--block" [disabled]="busy()" (click)="load(false)">Carica altri</button>
        }
      </div>
    }
  `,
})
export class AdminHistory {
  readonly group = input.required<AdminGroup>();
  /** Client dell'amministrazione (con il token admin del genitore). */
  readonly client = input.required<ApiClient>();
  /** Qualcosa nel gruppo è cambiato: il genitore ricarica l'elenco dei gruppi. */
  readonly changed = output<void>();

  private readonly confirm = inject(Confirm);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly actions = ACTION_FILTERS;
  protected readonly entityTypes: { value: EntityFilter; label: string }[] = [
    { value: '', label: 'Tutto' },
    { value: 'entry', label: 'Movimenti' },
    { value: 'member', label: 'Membri' },
    { value: 'import', label: 'Importazioni' },
    { value: 'group', label: 'Gruppo' },
  ];

  protected readonly open = signal(false);
  protected readonly busy = signal(false);
  protected readonly loaded = signal(false);
  protected readonly error = signal('');
  protected readonly entityType = signal<EntityFilter>('');
  protected readonly action = signal<(typeof ACTION_FILTERS)[number]['value']>('');
  /** Valore del campo datetime-local (ora del dispositivo). */
  protected readonly when = signal('');
  protected readonly preview = signal<{ target: Target; result: RevertResult; counts: string[] } | null>(null);
  private readonly events = signal<AuditEvent[]>([]);
  private readonly total = signal(0);
  private page = 1;

  protected readonly hasMore = computed(() => this.events().length < this.total());
  protected readonly rows = computed(() =>
    this.events().map((event) => ({
      event,
      view: describeHistoryEvent(event, this.group().currency),
      revertable: isRevertable(event, true),
    })),
  );

  private async act<T>(fn: () => Promise<T>): Promise<T | undefined> {
    this.busy.set(true);
    this.error.set('');
    try {
      return await fn();
    } catch (e) {
      this.error.set(
        e instanceof ApiError && e.status === 401 ? 'Token di amministrazione non valido: esci e rientra.' : e instanceof Error ? e.message : 'Errore.',
      );
      return undefined;
    } finally {
      this.busy.set(false);
    }
  }

  protected async toggle(): Promise<void> {
    if (this.open()) {
      this.open.set(false);
      return;
    }
    this.open.set(true);
    this.preview.set(null);
    await this.load(true);
  }

  protected async load(reset: boolean): Promise<void> {
    const page = reset ? 1 : this.page;
    const result = await this.act(() =>
      unwrap(
        this.client().GET('/api/admin/groups/{id}/audit', {
          params: {
            path: { id: this.group().id },
            query: { entityType: this.entityType() || undefined, action: this.action() || undefined, page, pageSize: PAGE_SIZE },
          },
        }),
      ),
    );
    if (!result) return;
    this.events.set(reset ? result.items : [...this.events(), ...result.items]);
    this.total.set(result.totalCount);
    this.page = page + 1;
    this.loaded.set(true);
  }

  protected setEntityType(value: string): void {
    this.entityType.set(this.entityTypes.find((t) => t.value === value)?.value ?? '');
    void this.load(true);
  }

  protected setAction(value: string): void {
    this.action.set(ACTION_FILTERS.find((a) => a.value === value)?.value ?? '');
    void this.load(true);
  }

  /** «Annulla» su un evento: come nel gruppo, ma senza i vincoli dei nomi protetti e anche per le modifiche del gruppo. */
  protected async revert(ev: AuditEvent): Promise<void> {
    if (!(await this.confirm.ask(revertPrompt(ev)))) return;
    const result = await this.act(() =>
      unwrap(
        this.client().POST('/api/admin/groups/{id}/audit/{eventId}/revert', {
          params: { path: { id: this.group().id, eventId: ev.id } },
        }),
      ),
    );
    if (!result) return;
    this.toasts.show(revertSummary(result), 'success');
    await this.afterChange();
  }

  protected previewFromInput(e: Event): void {
    e.preventDefault();
    const date = new Date(this.when());
    if (Number.isNaN(date.getTime())) {
      this.error.set('Data non valida.');
      return;
    }
    const iso = date.toISOString();
    void this.runPreview({ iso, label: `com'era il ${formatDateTime(iso)}` });
  }

  /** Lo stato subito dopo un evento: l'istante esatto dell'evento, così com'è arrivato dall'API. */
  protected previewAfter(ev: AuditEvent): void {
    void this.runPreview({ iso: ev.createdAt, label: `subito dopo l'evento del ${formatDateTime(ev.createdAt)}` });
  }

  private revertTo(target: Target, dryRun: boolean): Promise<RevertResult | undefined> {
    return this.act(() =>
      unwrap(
        this.client().POST('/api/admin/groups/{id}/revert-to', {
          params: { path: { id: this.group().id } },
          body: { timestamp: target.iso, dryRun },
        }),
      ),
    );
  }

  private async runPreview(target: Target): Promise<void> {
    this.preview.set(null);
    const result = await this.revertTo(target, true);
    if (result) this.preview.set({ target, result, counts: revertCounts(result) });
  }

  protected async apply(target: Target): Promise<void> {
    const ok = await this.confirm.ask({
      title: `Riportare «${this.group().name}» a ${target.label}?`,
      message:
        "Le modifiche successive a quel momento vengono annullate per tutti i membri del gruppo. Resta tutto nello storico: per tornare indietro puoi riportare il gruppo a subito prima di questa operazione.",
      confirmLabel: 'Riporta il gruppo',
      danger: true,
    });
    if (!ok) return;
    const result = await this.revertTo(target, false);
    if (!result) return;
    this.preview.set(null);
    this.toasts.show(revertSummary(result), 'success');
    await this.afterChange();
  }

  private async afterChange(): Promise<void> {
    this.changed.emit();
    await this.load(true);
  }
}
