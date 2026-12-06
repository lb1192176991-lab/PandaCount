import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GroupApi, isNetworkError, unwrap } from '../core/api';
import { formatDay, formatMonth, plural, today } from '../core/format';
import { formatCents } from '../core/money';
import { OfflineStore } from '../core/offline-store';
import { GroupSession } from '../core/session';
import { type PeriodKind, type Stats, barPercent, computeStats, fillMonths, formatMonthShort, periodRange, sharePercent } from '../core/stats';
import { inputValue } from '../core/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { DayPipe, MoneyPipe, MonthPipe } from '../shared/pipes';

/** Etichette sotto le colonne dei mesi: al massimo queste, le altre si leggono nella tabella. */
const MAX_MONTH_LABELS = 6;

/**
 * Statistiche del gruppo: spese totali, per categoria, per membro e per mese nel periodo scelto.
 * I grafici sono barre fatte con elementi normali e misure applicate via CSSOM ([style.x], ammesso dalla CSP);
 * ogni numero è scritto anche come testo, quindi la pagina si legge tutta senza i grafici.
 */
@Component({
  selector: 'app-stats',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, MoneyPipe, MonthPipe, DayPipe],
  template: `
    <a class="back" routerLink="/saldi"><app-icon name="chevronLeft" /> Saldi</a>
    <div class="page__head">
      <h1 class="page__title">Statistiche</h1>
    </div>

    <section class="card statistics__period" aria-label="Periodo">
      <div class="segmented segmented--full" role="radiogroup" aria-label="Periodo">
        @for (p of periods; track p.value) {
          <button type="button" role="radio" class="segmented__item" [attr.aria-checked]="kind() === p.value" (click)="kind.set(p.value)">
            {{ p.label }}
          </button>
        }
      </div>
      @if (kind() === 'range') {
        <div class="statistics__range">
          <label class="field">
            <span class="field__label">Dal</span>
            <input class="input" type="date" [value]="from()" (change)="from.set(value($event))" />
          </label>
          <label class="field">
            <span class="field__label">Al</span>
            <input class="input" type="date" [value]="to()" (change)="to.set(value($event))" />
          </label>
        </div>
      }
      <p class="muted small" data-testid="stats-period">{{ periodLabel() }}</p>
    </section>

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load()">Riprova</button>
      </div>
    }

    @if (stats(); as s) {
      @if (fromDevice()) {
        <p class="muted small statistics__offline" role="note" data-testid="stats-offline">
          Senza rete: statistiche calcolate dai movimenti salvati su questo dispositivo.
        </p>
      }

      <section class="card" aria-labelledby="st-riepilogo">
        <h2 class="card__title" id="st-riepilogo">Riepilogo</h2>
        <dl class="statistics__tiles">
          <div class="statistics__tile statistics__tile--main">
            <dt>Spese totali</dt>
            <dd data-testid="stats-total">{{ s.expensesCents | money: s.currency }}</dd>
          </div>
          <div class="statistics__tile">
            <dt>Numero di spese</dt>
            <dd data-testid="stats-count">{{ s.expenseCount }}</dd>
          </div>
          <div class="statistics__tile">
            <dt>Media per spesa</dt>
            <dd data-testid="stats-average">{{ s.averageExpenseCents | money: s.currency }}</dd>
          </div>
          @if (s.incomeCount) {
            <div class="statistics__tile">
              <dt>Entrate ({{ s.incomeCount }})</dt>
              <dd data-testid="stats-income">{{ s.incomeCents | money: s.currency }}</dd>
            </div>
          }
        </dl>
        <p class="muted small">
          {{ entriesLabel(s) }}
          @if (s.transferCount) {
            I rimborsi non contano come spese.
          }
        </p>
        @if (s.largestExpense; as l) {
          <a class="statistics__largest" [routerLink]="['/movimenti', l.id]" data-testid="stats-largest">
            <span class="statistics__largest-text">
              <span class="muted small">Spesa più grande</span>
              <strong>{{ l.description }}</strong>
              <span class="muted small">{{ l.date | day }} · pagata da {{ l.paidByName }}</span>
            </span>
            <strong class="statistics__amount">{{ l.totalCents | money: s.currency }}</strong>
            <app-icon name="chevronRight" />
          </a>
        }
        @if (s.originalCurrencies.length) {
          <h3 class="statistics__subtitle">Spese in valuta estera</h3>
          <ul class="statistics__currencies" data-testid="stats-currencies">
            @for (c of s.originalCurrencies; track c.currency) {
              <li>
                <span>{{ c.originalTotalCents | money: c.currency }} · {{ spese(c.expenseCount) }}</span>
                <span class="statistics__amount">{{ c.expensesCents | money: s.currency }}</span>
              </li>
            }
          </ul>
        }
      </section>

      @if (s.expenseCount || s.incomeCount) {
        <section class="card" aria-labelledby="st-categorie">
          <h2 class="card__title" id="st-categorie">Per categoria</h2>
          @if (categories().length) {
            <ul class="statistics__bars" data-testid="stats-categories">
              @for (c of categories(); track c.key) {
                <li class="statistics__row">
                  <span class="statistics__name" [class.muted]="c.category === null">{{ c.category ?? 'Senza categoria' }}</span>
                  <span class="statistics__amount">{{ c.expensesCents | money: s.currency }}</span>
                  <span class="statistics__note muted small">{{ c.share }}% · {{ spese(c.expenseCount) }}</span>
                  <span class="statistics__track" aria-hidden="true">
                    <span class="statistics__bar" [style.width.%]="c.pct"></span>
                  </span>
                </li>
              }
            </ul>
          } @else {
            <p class="muted">Nessuna spesa in questo periodo.</p>
          }
        </section>

        <section class="card" aria-labelledby="st-membri">
          <h2 class="card__title" id="st-membri">Per membro</h2>
          @if (members().length) {
            <p class="statistics__legend small" aria-hidden="true">
              <span><span class="statistics__swatch statistics__swatch--paid"></span> Ha pagato</span>
              <span><span class="statistics__swatch statistics__swatch--share"></span> La sua parte</span>
            </p>
            <ul class="statistics__members" data-testid="stats-members">
              @for (m of members(); track m.memberId) {
                <li class="statistics__member" [class.is-archived]="m.isArchived">
                  <span class="statistics__member-name">
                    <app-avatar [name]="m.memberName" [id]="m.memberId" size="sm" />
                    <span>{{ m.memberName }}</span>
                    @if (m.memberId === session.memberId()) {
                      <span class="badge badge--primary">tu</span>
                    }
                    @if (m.isArchived) {
                      <span class="badge">archiviato</span>
                    }
                  </span>
                  <p class="statistics__measure">
                    <span class="muted small">Ha pagato</span>
                    <strong class="statistics__amount" data-testid="stats-paid">{{ m.paidCents | money: s.currency }}</strong>
                    <span class="statistics__track" aria-hidden="true">
                      <span class="statistics__bar statistics__bar--paid" [style.width.%]="m.paidPct"></span>
                    </span>
                  </p>
                  <p class="statistics__measure">
                    <span class="muted small">La sua parte</span>
                    <strong class="statistics__amount" data-testid="stats-share">{{ m.shareCents | money: s.currency }}</strong>
                    <span class="statistics__track" aria-hidden="true">
                      <span class="statistics__bar statistics__bar--share" [style.width.%]="m.sharePct"></span>
                    </span>
                  </p>
                </li>
              }
            </ul>
          } @else {
            <p class="muted">Nessuna spesa in questo periodo.</p>
          }
        </section>

        <section class="card" aria-labelledby="st-mesi">
          <h2 class="card__title" id="st-mesi">Andamento per mese</h2>
          @if (monthBars().length > 1) {
            <div class="statistics__columns" aria-hidden="true" data-testid="stats-month-chart">
              @for (m of monthBars(); track m.month) {
                <span class="statistics__column" [title]="m.title">
                  <span class="statistics__column-track">
                    <span class="statistics__column-bar" [style.height.%]="m.pct"></span>
                  </span>
                  <span class="statistics__column-label">{{ m.label }}</span>
                </span>
              }
            </div>
          }
          <table class="statistics__table" data-testid="stats-months">
            <caption class="visually-hidden">
              Spese ed entrate per mese
            </caption>
            <thead>
              <tr>
                <th scope="col">Mese</th>
                <th scope="col" class="statistics__num">Spese</th>
                @if (s.incomeCount) {
                  <th scope="col" class="statistics__num">Entrate</th>
                }
              </tr>
            </thead>
            <tbody>
              @for (m of monthRows(); track m.month) {
                <tr>
                  <th scope="row">{{ m.month | month }}</th>
                  <td class="statistics__num">{{ m.expensesCents | money: s.currency }}</td>
                  @if (s.incomeCount) {
                    <td class="statistics__num">{{ m.incomeCents | money: s.currency }}</td>
                  }
                </tr>
              }
            </tbody>
          </table>
        </section>
      } @else {
        <div class="empty" data-testid="stats-empty">
          <app-icon name="receipt" />
          <p>{{ s.entryCount ? 'In questo periodo ci sono solo rimborsi.' : 'Nessun movimento in questo periodo.' }}</p>
        </div>
      }
    }
  `,
})
export class StatsPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly store = inject(OfflineStore);

  protected readonly periods: { value: PeriodKind; label: string }[] = [
    { value: 'all', label: 'Tutto' },
    { value: 'year', label: "Quest'anno" },
    { value: 'month', label: 'Questo mese' },
    { value: 'range', label: 'Intervallo' },
  ];

  protected readonly kind = signal<PeriodKind>('all');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly period = computed(() => periodRange(this.kind(), today(), this.from(), this.to()));

  protected readonly stats = signal<Stats | null>(null);
  protected readonly error = signal('');
  /** Le statistiche mostrate sono calcolate dai movimenti salvati sul dispositivo (senza rete). */
  protected readonly fromDevice = signal(false);

  protected readonly periodLabel = computed(() => {
    const { from, to } = this.period();
    if (from && to) return from > to ? 'La data iniziale viene dopo quella finale.' : `Dal ${formatDay(from)} al ${formatDay(to)}.`;
    if (from) return `Dal ${formatDay(from)} in poi.`;
    if (to) return `Fino al ${formatDay(to)}.`;
    return 'Tutti i movimenti del gruppo.';
  });

  protected readonly categories = computed(() => {
    const s = this.stats();
    if (!s) return [];
    const max = Math.max(0, ...s.categories.map((c) => c.expensesCents));
    return s.categories.map((c) => ({
      ...c,
      key: c.category ?? '\u0000',
      pct: barPercent(c.expensesCents, max),
      share: sharePercent(c.expensesCents, s.expensesCents),
    }));
  });

  /** Una sola scala per le due barre di ogni membro: si confrontano tra loro e tra membri. */
  protected readonly members = computed(() => {
    const s = this.stats();
    if (!s) return [];
    const max = Math.max(0, ...s.members.flatMap((m) => [m.paidCents, m.shareCents]));
    return s.members.map((m) => ({ ...m, paidPct: barPercent(m.paidCents, max), sharePct: barPercent(m.shareCents, max) }));
  });

  /** Colonne dell'andamento: tutti i mesi dal primo all'ultimo, in ordine di tempo. */
  protected readonly monthBars = computed(() => {
    const s = this.stats();
    if (!s) return [];
    const months = fillMonths(s.months);
    const max = Math.max(0, ...months.map((m) => m.expensesCents));
    const step = Math.ceil(months.length / MAX_MONTH_LABELS);
    return months.map((m, i) => ({
      month: m.month,
      pct: barPercent(m.expensesCents, max),
      // Un'etichetta ogni `step` colonne, e solo se ha lo spazio di `step` colonne davanti (non sporge dal grafico).
      label: i % step === 0 && i + step <= months.length ? formatMonthShort(m.month) : '',
      title: `${formatMonth(m.month)}: ${formatCents(m.expensesCents, s.currency)}`,
    }));
  });

  /** Tabella dei mesi: i più recenti per primi. */
  protected readonly monthRows = computed(() => [...(this.stats()?.months ?? [])].reverse());

  constructor() {
    effect(() => {
      this.session.version();
      this.session.group();
      this.period();
      untracked(() => void this.load());
    });
  }

  private request = 0;

  async load(): Promise<void> {
    // Vale solo l'ultima richiesta: cambiando periodo in fretta una risposta vecchia non sovrascrive quella nuova.
    const request = ++this.request;
    const groupId = this.session.group()?.groupId ?? '';
    const period = this.period();
    this.error.set('');
    try {
      const query = { ...(period.from ? { from: period.from } : {}), ...(period.to ? { to: period.to } : {}) };
      const s = await unwrap(this.api.client.GET('/api/stats', { params: { query } }));
      if (request !== this.request) return;
      this.stats.set(s);
      this.fromDevice.set(false);
    } catch (e) {
      if (request !== this.request) return;
      if (isNetworkError(e)) {
        const saved = await this.store.group(groupId);
        const entries = saved ? await this.store.entries(groupId) : [];
        if (request !== this.request) return;
        if (saved) {
          this.stats.set(computeStats(entries, saved.members, saved.me.group.currency, period));
          this.fromDevice.set(true);
          return;
        }
        this.stats.set(null);
        this.error.set('Per le statistiche serve la rete: su questo dispositivo non ci sono ancora dati salvati.');
        return;
      }
      this.stats.set(null);
      this.error.set(e instanceof Error ? e.message : 'Errore.');
    }
  }

  protected value(e: Event): string {
    return inputValue(e);
  }

  protected spese(n: number): string {
    return plural(n, 'spesa', 'spese');
  }

  protected entriesLabel(s: Stats): string {
    const parts = [this.spese(s.expenseCount)];
    if (s.incomeCount) parts.push(plural(s.incomeCount, 'entrata', 'entrate'));
    if (s.transferCount) parts.push(plural(s.transferCount, 'rimborso', 'rimborsi'));
    return `${plural(s.entryCount, 'movimento', 'movimenti')} nel periodo: ${parts.join(', ')}.`;
  }
}
