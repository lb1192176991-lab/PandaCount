import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { serverOrder } from '../core/split';
import { ApiError, type AuditEvent, type Entry, GroupApi, isNetworkError, unwrap } from '../core/api';
import { hasOriginal, rateFromApi, rateToInput } from '../core/currency';
import { Connectivity } from '../core/connectivity';
import { describeEvent } from '../core/audit';
import { ENTRY_TYPE_LABEL, formatDayLong } from '../core/format';
import { DeviceGroups } from '../core/device-groups';
import { OfflineStore } from '../core/offline-store';
import { GroupSession } from '../core/session';
import { Confirm, OFFLINE_HINT, Toasts } from '../core/ui';
import { Avatar } from '../shared/avatar';
import { EventItem } from '../shared/event-item';
import { Icon } from '../shared/icon';
import { MoneyPipe } from '../shared/pipes';

@Component({
  selector: 'app-entry-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, MoneyPipe, EventItem],
  template: `
    <a class="back" routerLink="/movimenti"><app-icon name="chevronLeft" /> Movimenti</a>

    @if (error()) {
      <div class="card" role="alert">{{ error() }}</div>
    }

    @if (entry(); as e) {
      <article class="detail" [class.detail--deleted]="!!e.deletedAt">
        <header class="detail__head">
          <span class="badge" [class]="'badge badge--' + e.type">{{ typeLabel(e.type) }}</span>
          <h1 class="detail__title">{{ e.description }}</h1>
          <p class="detail__amount">{{ e.totalCents | money: session.currency() }}</p>
          @if (original(e); as o) {
            <p class="muted small" data-testid="original-amount">
              {{ o.totalCents | money: o.currency }} · {{ e.totalCents | money: session.currency() }}
              @if (o.rate) {
                (cambio {{ o.rate }})
              }
            </p>
          }
          <p class="muted">
            {{ dayLong(e.date) }}
            @if (e.category) {
              · {{ e.category }}
            }
          </p>
          @if (e.deletedAt) {
            <p class="banner banner--danger" role="status"><app-icon name="trash" /> Movimento eliminato: non conta nei saldi.</p>
          }
        </header>

        <section class="card">
          <h2 class="card__title">{{ payerLabel(e) }}</h2>
          <div class="payer">
            <app-avatar [name]="e.paidByName" [id]="e.paidById" />
            <span class="payer__name">{{ e.paidByName }}</span>
            <span class="payer__amount">{{ e.totalCents | money: session.currency() }}</span>
          </div>
        </section>

        <section class="card">
          <h2 class="card__title">{{ sharesLabel(e) }}</h2>
          <ul class="shares">
            @for (s of sortShares(e); track s.memberId) {
              <li class="shares__row" [class.is-self]="s.memberId === session.memberId()">
                <app-avatar [name]="s.memberName" [id]="s.memberId" size="sm" />
                <span class="shares__name">
                  {{ s.memberName }}
                  @if (s.memberId === session.memberId()) {
                    <span class="badge badge--primary">tu</span>
                  }
                </span>
                @if (original(e); as o) {
                  @if (s.originalAmountCents !== null && s.originalAmountCents !== undefined) {
                    <span class="shares__original">{{ s.originalAmountCents | money: o.currency }}</span>
                  }
                }
                <span class="shares__amount">{{ s.amountCents | money: session.currency() }}</span>
              </li>
            }
          </ul>
        </section>

        @if (!session.readOnly()) {
          <div class="actions">
            @if (e.deletedAt) {
              <button type="button" class="btn btn--primary" [disabled]="busy() || offline()" (click)="restore(e)">
                <app-icon name="restore" /> Ripristina
              </button>
            } @else {
              @if (offline()) {
                <button type="button" class="btn btn--primary" disabled><app-icon name="edit" /> Modifica</button>
              } @else {
                <a class="btn btn--primary" [routerLink]="['/movimenti', e.id, 'modifica']"><app-icon name="edit" /> Modifica</a>
              }
              <button type="button" class="btn btn--danger-ghost" [disabled]="busy() || offline()" (click)="remove(e)">
                <app-icon name="trash" /> Elimina
              </button>
            }
          </div>
          @if (offline()) {
            <p class="muted small" role="note">{{ offlineHint }}</p>
          }
        }

        <section class="card">
          <h2 class="card__title">Storico delle modifiche</h2>
          @if (savedHistory()) {
            <p class="muted small">Senza rete si vedono solo le modifiche salvate su questo dispositivo.</p>
          }
          @if (history().length) {
            <ol class="events">
              @for (ev of history(); track ev.id) {
                <li><app-event-item [event]="ev" [linkEntries]="false" /></li>
              }
            </ol>
          } @else {
            <p class="muted">Nessuna modifica registrata.</p>
          }
        </section>
      </article>
    } @else if (!error()) {
      <p class="muted center" role="status">Caricamento…</p>
    }
  `,
})
export class EntryDetailPage {
  readonly id = input.required<string>();
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly confirm = inject(Confirm);
  private readonly toasts = inject(Toasts);
  private readonly store = inject(OfflineStore);
  private readonly devices = inject(DeviceGroups);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = OFFLINE_HINT;

  protected readonly entry = signal<Entry | null>(null);
  /** Lo storico mostrato viene dalle attività salvate sul dispositivo (può essere parziale). */
  protected readonly savedHistory = signal(false);
  private readonly events = signal<AuditEvent[]>([]);
  protected readonly history = computed(() =>
    this.events()
      .map((ev) => describeEvent(ev, this.session.currency()))
      .reverse(),
  );
  protected readonly error = signal('');
  protected readonly busy = signal(false);

  constructor() {
    effect(() => {
      const id = this.id();
      this.session.version();
      untracked(() => void this.load(id));
    });
  }

  private request = 0;

  async load(id: string): Promise<void> {
    // Come entry-list: vale solo la risposta dell'ultima richiesta (id cambiato o ricarica nel frattempo).
    const request = ++this.request;
    this.error.set('');
    const groupId = this.devices.active()?.groupId ?? '';
    if (this.entry()?.id !== id) {
      this.entry.set(null);
      this.events.set([]);
      // Prima il movimento salvato sul dispositivo, poi la rete lo aggiorna.
      void this.showSaved(request, groupId, id, false);
    }
    try {
      const [entry, events] = await Promise.all([
        unwrap(this.api.client.GET('/api/entries/{id}', { params: { path: { id } } })),
        unwrap(this.api.client.GET('/api/entries/{id}/history', { params: { path: { id } } })),
      ]);
      if (request !== this.request) return;
      this.entry.set(entry);
      this.events.set(events);
      this.savedHistory.set(false);
      this.fromNetwork = request;
    } catch (e) {
      if (request !== this.request) return;
      if (isNetworkError(e) && (await this.showSaved(request, groupId, id, true))) return;
      if (request !== this.request) return;
      this.entry.set(null);
      this.events.set([]);
      this.error.set(e instanceof Error ? e.message : 'Errore.');
    }
  }

  private fromNetwork = 0;

  /** Movimento e storico dell'ultima sincronizzazione. false se sul dispositivo non c'è. */
  private async showSaved(request: number, groupId: string, id: string, fallback: boolean): Promise<boolean> {
    const [entry, saved] = await Promise.all([this.store.entry(groupId, id), this.store.group(groupId)]);
    if (!entry || request !== this.request) return false;
    // L'anteprima non sostituisce la risposta della rete, se è già arrivata.
    if (!fallback && this.fromNetwork === request) return false;
    this.entry.set(entry);
    // /api/audit è dal più recente; lo storico del movimento è in ordine di tempo.
    this.events.set((saved?.audit ?? []).filter((ev) => ev.entityType === 'entry' && ev.entityId === id).reverse());
    this.savedHistory.set(true);
    return true;
  }

  /** Quote nell'ordine con cui il server distribuisce i resti (nome, poi id). */
  protected sortShares(e: Entry): Entry['shares'] {
    return serverOrder(e.shares.map((s) => ({ ...s, id: s.memberId, name: s.memberName })));
  }

  /** Importo nella valuta in cui il movimento è stato inserito, se diversa da quella del gruppo. */
  protected original(e: Entry): { currency: string; totalCents: number; rate: string } | null {
    if (!hasOriginal(e)) return null;
    const rate = rateFromApi(e.exchangeRate);
    return { currency: e.originalCurrency, totalCents: e.originalTotalCents, rate: rate ? rateToInput(rate) : '' };
  }

  protected typeLabel(t: string): string {
    return ENTRY_TYPE_LABEL[t] ?? t;
  }

  protected dayLong(d: string): string {
    const text = formatDayLong(d);
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  protected payerLabel(e: Entry): string {
    return e.type === 'transfer' ? 'Chi ha dato' : e.type === 'income' ? 'Ricevuta da' : 'Pagato da';
  }

  protected sharesLabel(e: Entry): string {
    return e.type === 'transfer' ? 'Chi ha ricevuto' : e.type === 'income' ? 'Spetta a' : 'Diviso tra';
  }

  protected async remove(e: Entry): Promise<void> {
    const ok = await this.confirm.ask({
      title: `Eliminare «${e.description}»?`,
      message: 'Il movimento non conterà più nei saldi. Potrai ripristinarlo da qui o dall\'elenco (filtro "Mostra anche gli eliminati").',
      confirmLabel: 'Elimina',
      danger: true,
    });
    if (!ok) return;
    this.busy.set(true);
    try {
      // Con la versione vista dall'utente: se nel frattempo qualcuno ha cambiato il movimento il server rifiuta (409).
      // I movimenti salvati sul dispositivo prima della concorrenza non hanno `version`: si elimina come prima.
      const query = e.version ? { expectedVersion: e.version } : {};
      await unwrap(this.api.client.DELETE('/api/entries/{id}', { params: { path: { id: e.id }, query } }));
      this.session.changed();
      this.toasts.show('Movimento eliminato.', 'success', { label: 'Annulla', run: () => void this.restore(e) });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'entry_conflict') {
        // Niente eliminazione alla cieca: si mostra il movimento com'è adesso e l'utente decide di nuovo.
        this.toasts.show('Il movimento è stato modificato da qualcun altro: non è stato eliminato. Ecco com\'è adesso.', 'error');
        await this.load(e.id);
      } else this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }

  protected async restore(e: Entry): Promise<void> {
    this.busy.set(true);
    try {
      await unwrap(this.api.client.POST('/api/entries/{id}/restore', { params: { path: { id: e.id } } }));
      this.session.changed();
      this.toasts.show('Movimento ripristinato.', 'success');
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
