import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Balance, GroupApi, type Settlement, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { formatCents } from '../core/domain/money';
import { today } from '../core/domain/format';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { GroupSession } from '../core/group/session';
import { Confirm, offlineHintText, Toasts } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { MoneyPipe } from '../shared/pipes';
import { transferRequest } from '../entries/entry-request';
import { PaymentOptions } from '../shared/payment-options';
import { type MemberPayment, paymentOf } from '../core/domain/payment';

@Component({
  selector: 'app-balances',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, MoneyPipe, PaymentOptions],
  template: `
    <div class="page__head page__head--row">
      <h1 class="page__title" i18n="@@balances.title">Saldi</h1>
      <span class="row">
        <a class="btn btn--ghost btn--small" routerLink="/statistiche" i18n="@@balances.statsLink"><app-icon name="filter" /> Statistiche</a>
        <a class="btn btn--ghost btn--small" routerLink="/membri" i18n="@@balances.membersLink"><app-icon name="group" /> Membri</a>
      </span>
    </div>

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load()" i18n="@@balances.retry">Riprova</button>
      </div>
    }

    @if (self(); as b) {
      <section class="hero-balance" [class.hero-balance--positive]="b.balanceCents > 0" [class.hero-balance--negative]="b.balanceCents < 0">
        <span class="hero-balance__label" i18n="@@balances.hero.label">Il tuo saldo, {{ b.memberName }}</span>
        <span class="hero-balance__amount">{{ b.balanceCents | money: session.currency() : true }}</span>
        <span class="hero-balance__hint">
          {{ heroHint(b.balanceCents) }}
        </span>
      </section>
    }

    <section class="card">
      <h2 class="card__title" i18n="@@balances.perMember.title">Per membro</h2>
      @if (rows().length) {
        <ul class="balances">
          @for (r of rows(); track r.memberId) {
            <li class="balance" [class.is-self]="r.memberId === session.memberId()" [class.is-archived]="r.isArchived">
              <app-avatar [name]="r.memberName" [id]="r.memberId" size="sm" />
              <span class="balance__name">
                {{ r.memberName }}
                @if (r.memberId === session.memberId()) {
                  <span class="badge badge--primary" i18n="@@balances.badge.self">tu</span>
                }
                @if (r.isArchived) {
                  <span class="badge" i18n="@@balances.badge.archived">archiviato</span>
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
        <p class="muted" i18n="@@balances.perMember.empty">Non ci sono ancora membri.</p>
      }
    </section>

    <section class="card">
      <h2 class="card__title" i18n="@@balances.settlements.title">Rimborsi suggeriti</h2>
      @if (settlements().length) {
        <p class="muted small" i18n="@@balances.settlements.intro">Il modo più semplice per tornare tutti in pari.</p>
        <ul class="settlements">
          @for (s of settlements(); track s.fromMemberId + s.toMemberId) {
            <li class="settlement">
              <span class="settlement__text" i18n="Rimborso suggerito: chi deve dare quanto a chi; devi = il debitore sei tu@@balances.settlement.text">
                <strong>{{ name(s.fromMemberId, s.fromName) }}</strong> {isSelf(s.fromMemberId), select, true {devi} other {deve}}
                <strong class="settlement__amount">{{ s.amountCents | money: session.currency() }}</strong>
                a <strong>{{ name(s.toMemberId, s.toName) }}</strong>
              </span>
              @if (!session.readOnly()) {
                <button type="button" class="btn btn--small btn--primary" [disabled]="busy() || offline()" (click)="markPaid(s)" i18n="@@balances.settlement.markPaid">
                  <app-icon name="check" /> Segna come pagato
                </button>
              }
              @if (paymentOf(s.toMemberId); as payment) {
                <app-payment-options [payment]="payment" [name]="s.toName" [amountCents]="s.amountCents" [currency]="session.currency()" />
              }
            </li>
          }
        </ul>
        @if (offline() && !session.readOnly()) {
          <p class="muted small" role="note">{{ offlineHint }}</p>
        }
      } @else if (loaded()) {
        <p class="empty-inline" i18n="@@balances.settlements.empty"><app-icon name="check" /> Tutti in pari, niente da rimborsare.</p>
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
  protected readonly offlineHint = offlineHintText();

  private readonly balances = signal<Balance[]>([]);
  protected readonly settlements = signal<Settlement[]>([]);
  protected readonly loaded = signal(false);
  private readonly loader = new OfflineFirst();
  protected readonly error = this.loader.error;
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

  load(): Promise<void> {
    const groupId = this.session.group()?.groupId ?? '';
    const show = (balances: Balance[], settlements: Settlement[], loaded = true) => {
      this.balances.set(balances);
      this.settlements.set(settlements);
      this.loaded.set(loaded);
    };
    // Prima i saldi salvati sul dispositivo (all'apertura e al cambio di gruppo), poi la rete li aggiorna.
    // Senza rete restano saldi e rimborsi calcolati dal server all'ultima sincronizzazione.
    return this.loader.load({
      key: groupId,
      preview: true,
      remote: () => Promise.all([unwrap(this.api.client.GET('/api/balances')), unwrap(this.api.client.GET('/api/settlements'))]),
      saved: () => this.store.group(groupId),
      showRemote: ([b, s]) => show(b.balances, s),
      showSaved: (saved) => show(saved.balances, saved.settlements),
      clear: () => show([], [], false),
    });
  }

  /** Dati di pagamento di chi riceve (dai membri, anche quelli salvati per l'uso offline). */
  protected paymentOf(memberId: string): MemberPayment | null {
    return paymentOf(this.session.members(), memberId);
  }

  protected isSelf(id: string): boolean {
    return id === this.session.memberId();
  }

  protected heroHint(cents: number): string {
    if (cents > 0) return $localize`:@@balances.hero.hintCredit:Gli altri ti devono questa cifra.`;
    if (cents < 0) return $localize`:@@balances.hero.hintDebt:Devi dare questa cifra agli altri.`;
    return $localize`:@@balances.hero.hintEven:Sei in pari.`;
  }

  protected name(id: string, fallback: string): string {
    return this.isSelf(id) ? $localize`:@@balances.selfName:${fallback}:name: (tu)` : fallback;
  }

  /** "Segna come pagato" = movimento transfer dal debitore al creditore. */
  protected async markPaid(s: Settlement): Promise<void> {
    const amount = formatCents(s.amountCents, this.session.currency());
    const ok = await this.confirm.ask({
      title: $localize`:@@balances.markPaid.confirmTitle:Segnare come pagato?`,
      message: $localize`:@@balances.markPaid.confirmMessage:Verrà registrato un rimborso: ${s.fromName}:from: ha dato ${amount}:amount: a ${s.toName}:to:.`,
      confirmLabel: $localize`:@@balances.markPaid.confirmLabel:Segna come pagato`,
    });
    if (!ok) return;
    this.busy.set(true);
    try {
      await unwrap(
        this.api.client.POST('/api/entries', {
          body: transferRequest({ date: today(), description: $localize`:Descrizione del movimento di rimborso creato da Segna come pagato@@balances.markPaid.entryDescription:Rimborso`, paidById: s.fromMemberId, totalCents: s.amountCents }, s.toMemberId),
        }),
      );
      this.toasts.show($localize`:@@balances.markPaid.done:Registrato: ${s.fromName}:from: → ${s.toName}:to: ${amount}:amount:.`, 'success');
      this.session.changed();
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(false);
    }
  }
}
