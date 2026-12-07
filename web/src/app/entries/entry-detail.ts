import { ChangeDetectionStrategy, Component, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { serverOrder } from '../core/domain/split';
import { ApiError, type AuditEvent, type Entry, GroupApi, unwrap } from '../core/http/api';
import { hasOriginal, rateFromApi, rateToInput } from '../core/domain/currency';
import { Connectivity } from '../core/http/connectivity';
import { entryTypeLabel, formatDayLong } from '../core/domain/format';
import { DeviceGroups } from '../core/group/device-groups';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { GroupSession } from '../core/group/session';
import { Confirm, offlineHintText, Toasts } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { MoneyPipe } from '../shared/pipes';
import { EntryHistory } from './entry-history';

@Component({
  selector: 'app-entry-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, MoneyPipe, EntryHistory],
  template: `
    <a class="back" routerLink="/movimenti" i18n="@@entries.detail.back"><app-icon name="chevronLeft" /> Movimenti</a>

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
                <ng-container i18n="@@entries.detail.rate">(cambio {{ o.rate }})</ng-container>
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
            <p class="banner banner--danger" role="status" i18n="@@entries.detail.deletedBanner"><app-icon name="trash" /> Movimento eliminato: non conta nei saldi.</p>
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
                    <span class="badge badge--primary" i18n="@@entries.detail.you">tu</span>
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
              <button type="button" class="btn btn--primary" [disabled]="busy() || offline()" (click)="restore(e)" i18n="@@entries.detail.restore">
                <app-icon name="restore" /> Ripristina
              </button>
            } @else {
              @if (offline()) {
                <button type="button" class="btn btn--primary" disabled i18n="@@entries.detail.edit"><app-icon name="edit" /> Modifica</button>
              } @else {
                <a class="btn btn--primary" [routerLink]="['/movimenti', e.id, 'modifica']" i18n="@@entries.detail.edit"><app-icon name="edit" /> Modifica</a>
              }
              <button type="button" class="btn btn--danger-ghost" [disabled]="busy() || offline()" (click)="remove(e)" i18n="@@entries.detail.delete">
                <app-icon name="trash" /> Elimina
              </button>
            }
          </div>
          @if (offline()) {
            <p class="muted small" role="note">{{ offlineHint }}</p>
          }
        }

        <app-entry-history [events]="events()" [saved]="savedHistory()" />
      </article>
    } @else if (!error()) {
      <p class="muted center" role="status" i18n="@@entries.detail.loading">Caricamento…</p>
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
  protected readonly offlineHint = offlineHintText();

  protected readonly entry = signal<Entry | null>(null);
  /** Lo storico mostrato viene dalle attività salvate sul dispositivo (può essere parziale). */
  protected readonly savedHistory = signal(false);
  protected readonly events = signal<AuditEvent[]>([]);
  private readonly loader = new OfflineFirst();
  protected readonly error = this.loader.error;
  protected readonly busy = signal(false);

  constructor() {
    effect(() => {
      const id = this.id();
      this.session.version();
      untracked(() => void this.load(id));
    });
  }

  load(id: string): Promise<void> {
    // Come entry-list: vale solo la risposta dell'ultima richiesta (id cambiato o ricarica nel frattempo).
    const groupId = this.devices.active()?.groupId ?? '';
    const show = (entry: Entry | null, events: AuditEvent[]) => {
      this.entry.set(entry);
      this.events.set(events);
    };
    // Prima il movimento salvato sul dispositivo, poi la rete lo aggiorna.
    if (!this.loader.isShowing(id)) show(null, []);
    return this.loader.load({
      key: id,
      preview: true,
      remote: () =>
        Promise.all([
          unwrap(this.api.client.GET('/api/entries/{id}', { params: { path: { id } } })),
          unwrap(this.api.client.GET('/api/entries/{id}/history', { params: { path: { id } } })),
        ]),
      // Movimento e storico dell'ultima sincronizzazione (se il movimento sul dispositivo non c'è, niente).
      saved: async () => {
        const [entry, saved] = await Promise.all([this.store.entry(groupId, id), this.store.group(groupId)]);
        return entry ? { entry, audit: saved?.audit ?? [] } : null;
      },
      showRemote: ([entry, events]) => {
        show(entry, events);
        this.savedHistory.set(false);
      },
      showSaved: ({ entry, audit }) => {
        // /api/audit è dal più recente; lo storico del movimento è in ordine di tempo.
        show(entry, audit.filter((ev) => ev.entityType === 'entry' && ev.entityId === id).reverse());
        this.savedHistory.set(true);
      },
      // In caso di errore non resta il movimento di prima, nemmeno se è lo stesso.
      clear: () => show(null, []),
      keepOnError: false,
    });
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
    return entryTypeLabel(t);
  }

  protected dayLong(d: string): string {
    const text = formatDayLong(d);
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  protected payerLabel(e: Entry): string {
    return e.type === 'transfer'
      ? $localize`:@@entries.detail.payer.transfer:Chi ha dato`
      : e.type === 'income'
        ? $localize`:@@entries.detail.payer.income:Ricevuta da`
        : $localize`:@@entries.detail.payer.expense:Pagato da`;
  }

  protected sharesLabel(e: Entry): string {
    return e.type === 'transfer'
      ? $localize`:@@entries.detail.shares.transfer:Chi ha ricevuto`
      : e.type === 'income'
        ? $localize`:@@entries.detail.shares.income:Spetta a`
        : $localize`:@@entries.detail.shares.expense:Diviso tra`;
  }

  protected async remove(e: Entry): Promise<void> {
    const ok = await this.confirm.ask({
      title: $localize`:@@entries.detail.deleteConfirm.title:Eliminare «${e.description}:description:»?`,
      message: $localize`:@@entries.detail.deleteConfirm.message:Il movimento non conterà più nei saldi. Potrai ripristinarlo da qui o dall'elenco (filtro "Mostra anche gli eliminati").`,
      confirmLabel: $localize`:@@common.delete:Elimina`,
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
      this.toasts.show($localize`:@@entries.detail.deleted:Movimento eliminato.`, 'success', { label: $localize`:@@common.cancel:Annulla`, run: () => void this.restore(e) });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'entry_conflict') {
        // Niente eliminazione alla cieca: si mostra il movimento com'è adesso e l'utente decide di nuovo.
        this.toasts.show(
          $localize`:@@entries.detail.deleteConflict:Il movimento è stato modificato da qualcun altro: non è stato eliminato. Ecco com'è adesso.`,
          'error',
        );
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
      this.toasts.show($localize`:@@entries.detail.restored:Movimento ripristinato.`, 'success');
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
