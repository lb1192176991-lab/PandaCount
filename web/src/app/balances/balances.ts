import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Balance, GroupApi, type Settlement, isNetworkError, unwrap } from '../core/api';
import { Connectivity } from '../core/connectivity';
import { formatCents } from '../core/money';
import { today } from '../core/format';
import { OfflineStore } from '../core/offline-store';
import { GroupSession } from '../core/session';
import { Confirm, OFFLINE_HINT, Toasts } from '../core/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { MoneyPipe } from '../shared/pipes';

@Component({
  selector: 'app-balances',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, MoneyPipe],
  template: `
    <div class="page__head page__head--row">
      <h1 class="page__title">Saldi</h1>
      <span class="row">
        <a class="btn btn--ghost btn--small" routerLink="/statistiche"><app-icon name="filter" /> Statistiche</a>
        <a class="btn btn--ghost btn--small" routerLink="/membri"><app-icon name="group" /> Membri</a>
      </span>
    </div>

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load()">Riprova</button>
      </div>
    }

    @if (self(); as b) {
      <section class="hero-balance" [class.hero-balance--positive]="b.balanceCents > 0" [class.hero-balance--negative]="b.balanceCents < 0">
        <span class="hero-balance__label">Il tuo saldo, {{ b.memberName }}</span>
        <span class="hero-balance__amount">{{ b.balanceCents | money: session.currency() : true }}</span>
        <span class="hero-balance__hint">
          {{ b.balanceCents > 0 ? 'Gli altri ti devono questa cifra.' : b.balanceCents < 0 ? 'Devi dare questa cifra agli altri.' : 'Sei in pari.' }}
        </span>
      </section>
    }

    <section class="card">
      <h2 class="card__title">Per membro</h2>
      @if (rows().length) {
        <ul class="balances">
          @for (r of rows(); track r.memberId) {
            <li class="balance" [class.is-self]="r.memberId === session.memberId()" [class.is-archived]="r.isArchived">
              <app-avatar [name]="r.memberName" [id]="r.memberId" size="sm" />
              <span class="balance__name">
                {{ r.memberName }}
                @if (r.memberId === session.memberId()) {
                  <span class="badge badge--primary">tu</span>
                }
                @if (r.isArchived) {
                  <span class="badge">archiviato</span>
                }
              </span>
              <span
                class="balance__amount"
                [class.is-positive]="r.balanceCents > 0"
                [class.is-negative]="r.balanceCents < 0"
                data-testid="balance-amount"
              >{{ r.balanceCents | money: session.currency() : true }}</span>
              <span class="balance__track" aria-hidden="true">
                <span class="balance__half balance__half--neg">
                  @if (r.balanceCents < 0) {
                    <span class="balance__bar balance__bar--neg" [style.width.%]="r.pct"></span>
                  }
                </span>
                <span class="balance__half balance__half--pos">
                  @if (r.balanceCents > 0) {
                    <span class="balance__bar balance__bar--pos" [style.width.%]="r.pct"></span>
                  }
                </span>
              </span>
            </li>
          }
        </ul>
      } @else if (loaded()) {
        <p class="muted">Non ci sono ancora membri.</p>
      }
    </section>

    <section class="card">
      <h2 class="card__title">Rimborsi suggeriti</h2>
      @if (settlements().length) {
        <p class="muted small">Il modo più semplice per tornare tutti in pari.</p>
        <ul class="settlements">
          @for (s of settlements(); track s.fromMemberId + s.toMemberId) {
            <li class="settlement">
              <span class="settlement__text">
                <strong>{{ name(s.fromMemberId, s.fromName) }}</strong> {{ s.fromMemberId === session.memberId() ? 'devi' : 'deve' }}
                <strong class="settlement__amount">{{ s.amountCents | money: session.currency() }}</strong>
                a <strong>{{ name(s.toMemberId, s.toName) }}</strong>
              </span>
              @if (!session.readOnly()) {
                <button type="button" class="btn btn--small btn--primary" [disabled]="busy() || offline()" (click)="markPaid(s)">
                  <app-icon name="check" /> Segna come pagato
                </button>
              }
            </li>
          }
        </ul>
        @if (offline() && !session.readOnly()) {
          <p class="muted small" role="note">{{ offlineHint }}</p>
        }
      } @else if (loaded()) {
        <p class="empty-inline"><app-icon name="check" /> Tutti in pari, niente da rimborsare.</p>
      }
    </section>
  `,
})
export class BalancesPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly confirm = inject(Confirm);
  private readonly toasts = inject(Toasts);
  private readonly store = inject(OfflineStore);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = OFFLINE_HINT;

  private readonly balances = signal<Balance[]>([]);
  protected readonly settlements = signal<Settlement[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal('');
  protected readonly busy = signal(false);

  protected readonly self = computed(() => this.balances().find((b) => b.memberId === this.session.memberId()) ?? null);
  /** Archiviati in pari nascosti; barre proporzionali al saldo più grande in valore assoluto. */
  protected readonly rows = computed(() => {
    const list = this.balances().filter((b) => !b.isArchived || b.balanceCents !== 0);
    const max = Math.max(1, ...list.map((b) => Math.abs(b.balanceCents)));
    return [...list]
      .sort((a, b) => b.balanceCents - a.balanceCents)
      .map((b) => ({ ...b, pct: Math.max(b.balanceCents === 0 ? 0 : 2, Math.round((Math.abs(b.balanceCents) * 100) / max)) }));
  });

  constructor() {
    effect(() => {
      this.session.version();
      this.session.group();
      untracked(() => void this.load());
    });
  }

  private request = 0;
  /** Gruppo a cui appartengono i saldi mostrati. */
  private shownFor: string | null = null;

  async load(): Promise<void> {
    // Vale solo l'ultima richiesta: dopo un cambio di gruppo una risposta vecchia non sovrascrive i saldi.
    const request = ++this.request;
    const groupId = this.session.group()?.groupId ?? '';
    this.error.set('');
    // Prima i saldi salvati sul dispositivo (all'apertura e al cambio di gruppo), poi la rete li aggiorna.
    if (this.shownFor !== groupId) void this.showSaved(request, groupId, false);
    try {
      const [b, s] = await Promise.all([unwrap(this.api.client.GET('/api/balances')), unwrap(this.api.client.GET('/api/settlements'))]);
      if (request !== this.request) return;
      this.balances.set(b.balances);
      this.settlements.set(s);
      this.loaded.set(true);
      this.shownFor = groupId;
    } catch (e) {
      if (request !== this.request) return;
      // Senza rete: saldi e rimborsi calcolati dal server all'ultima sincronizzazione.
      if (isNetworkError(e) && (await this.showSaved(request, groupId, true))) return;
      if (request !== this.request) return;
      if (this.shownFor !== groupId) {
        this.balances.set([]);
        this.settlements.set([]);
        this.loaded.set(false);
      }
      this.error.set(e instanceof Error ? e.message : 'Errore.');
    }
  }

  private async showSaved(request: number, groupId: string, fallback: boolean): Promise<boolean> {
    const saved = await this.store.group(groupId);
    if (!saved || request !== this.request) return false;
    if (!fallback && this.shownFor === groupId) return false;
    this.balances.set(saved.balances);
    this.settlements.set(saved.settlements);
    this.loaded.set(true);
    this.shownFor = groupId;
    return true;
  }

  protected name(id: string, fallback: string): string {
    return id === this.session.memberId() ? `${fallback} (tu)` : fallback;
  }

  /** "Segna come pagato" = movimento transfer dal debitore al creditore. */
  protected async markPaid(s: Settlement): Promise<void> {
    const amount = formatCents(s.amountCents, this.session.currency());
    const ok = await this.confirm.ask({
      title: 'Segnare come pagato?',
      message: `Verrà registrato un rimborso: ${s.fromName} ha dato ${amount} a ${s.toName}.`,
      confirmLabel: 'Segna come pagato',
    });
    if (!ok) return;
    this.busy.set(true);
    try {
      await unwrap(
        this.api.client.POST('/api/entries', {
          body: {
            date: today(),
            type: 'transfer',
            description: 'Rimborso',
            paidById: s.fromMemberId,
            totalCents: s.amountCents,
            splitMode: 'exact',
            shares: [{ memberId: s.toMemberId, amountCents: s.amountCents }],
          },
        }),
      );
      this.toasts.show(`Registrato: ${s.fromName} → ${s.toName} ${amount}.`, 'success');
      this.session.changed();
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(false);
    }
  }
}
