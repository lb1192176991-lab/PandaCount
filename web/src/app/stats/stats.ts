import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GroupApi, unwrap } from '../core/http/api';
import { formatDay, formatMonth, plural, today } from '../core/domain/format';
import { formatCents } from '../core/domain/money';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { GroupSession } from '../core/group/session';
import { type PeriodKind, type Stats, barPercent, computeStats, fillMonths, formatMonthShort, periodRange, sharePercent } from './stats-calc';
import { inputValue } from '../core/ui/ui';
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
    <a class="back" routerLink="/saldi" i18n="@@stats.back"><app-icon name="chevronLeft" /> Saldi</a>
    <div class="page__head">
      <h1 class="page__title" i18n="@@stats.title">Statistiche</h1>
    </div>

    <section class="card statistics__period" aria-label="Periodo" i18n-aria-label="@@stats.period.ariaLabel">
      <div class="segmented segmented--full" role="radiogroup" aria-label="Periodo" i18n-aria-label="@@stats.period.ariaLabel">
        @for (p of periods; track p.value) {
          <button type="button" role="radio" class="segmented__item" [attr.aria-checked]="kind() === p.value" (click)="kind.set(p.value)">
            {{ p.label }}
          </button>
        }
      </div>
      @if (kind() === 'range') {
        <div class="statistics__range">
          <label class="field">
            <span class="field__label" i18n="Data iniziale dell'intervallo@@stats.range.from">Dal</span>
            <input class="input" type="date" [value]="from()" (change)="from.set(value($event))" />
          </label>
          <label class="field">
            <span class="field__label" i18n="Data finale dell'intervallo@@stats.range.to">Al</span>
            <input class="input" type="date" [value]="to()" (change)="to.set(value($event))" />
          </label>
        </div>
      }
      <p class="muted small" data-testid="stats-period">{{ periodLabel() }}</p>
    </section>

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load()" i18n="@@stats.retry">Riprova</button>
      </div>
    }

    @if (stats(); as s) {
      @if (fromDevice()) {
        <p class="muted small statistics__offline" role="note" data-testid="stats-offline" i18n="@@stats.offlineNote">
          Senza rete: statistiche calcolate dai movimenti salvati su questo dispositivo.
        </p>
      }

      <section class="card" aria-labelledby="st-riepilogo">
        <h2 class="card__title" id="st-riepilogo" i18n="@@stats.summary.title">Riepilogo</h2>
        <dl class="statistics__tiles">
          <div class="statistics__tile statistics__tile--main">
            <dt i18n="@@stats.summary.total">Spese totali</dt>
            <dd data-testid="stats-total">{{ s.expensesCents | money: s.currency }}</dd>
          </div>
          <div class="statistics__tile">
            <dt i18n="@@stats.summary.count">Numero di spese</dt>
            <dd data-testid="stats-count">{{ s.expenseCount }}</dd>
          </div>
          <div class="statistics__tile">
            <dt i18n="@@stats.summary.average">Media per spesa</dt>
            <dd data-testid="stats-average">{{ s.averageExpenseCents | money: s.currency }}</dd>
          </div>
          @if (s.incomeCount) {
            <div class="statistics__tile">
              <dt i18n="@@stats.summary.income">Entrate ({{ s.incomeCount }})</dt>
              <dd data-testid="stats-income">{{ s.incomeCents | money: s.currency }}</dd>
            </div>
          }
        </dl>
        <p class="muted small">
          {{ entriesLabel(s) }}
          @if (s.transferCount) {
            <ng-container i18n="@@stats.summary.transfersNote">I rimborsi non contano come spese.</ng-container>
          }
        </p>
        @if (s.largestExpense; as l) {
          <a class="statistics__largest" [routerLink]="['/movimenti', l.id]" data-testid="stats-largest">
            <span class="statistics__largest-text">
              <span class="muted small" i18n="@@stats.largest.label">Spesa più grande</span>
              <strong>{{ l.description }}</strong>
              <span class="muted small" i18n="@@stats.largest.meta">{{ l.date | day }} · pagata da {{ l.paidByName }}</span>
            </span>
            <strong class="statistics__amount">{{ l.totalCents | money: s.currency }}</strong>
            <app-icon name="chevronRight" />
          </a>
        }
        @if (s.originalCurrencies.length) {
          <h3 class="statistics__subtitle" i18n="@@stats.currencies.title">Spese in valuta estera</h3>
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
          <h2 class="card__title" id="st-categorie" i18n="@@stats.categories.title">Per categoria</h2>
          @if (categories().length) {
            <ul class="statistics__bars" data-testid="stats-categories">
              @for (c of categories(); track c.key) {
                <li class="statistics__row">
                  <span class="statistics__name" [class.muted]="c.category === null">{{ c.category ?? noCategory }}</span>
                  <span class="statistics__amount">{{ c.expensesCents | money: s.currency }}</span>
                  <span class="statistics__note muted small">{{ c.share }}% · {{ spese(c.expenseCount) }}</span>
                  <span class="statistics__track" aria-hidden="true">
                    <span class="statistics__bar" [style.width.%]="c.pct"></span>
                  </span>
                </li>
              }
            </ul>
          } @else {
            <p class="muted" i18n="@@stats.noExpenses">Nessuna spesa in questo periodo.</p>
          }
        </section>

        <section class="card" aria-labelledby="st-membri">
          <h2 class="card__title" id="st-membri" i18n="@@stats.members.title">Per membro</h2>
          @if (members().length) {
            <p class="statistics__legend small" aria-hidden="true">
              <span i18n="@@stats.members.paid"><span class="statistics__swatch statistics__swatch--paid"></span> Ha pagato</span>
              <span i18n="@@stats.members.share"><span class="statistics__swatch statistics__swatch--share"></span> La sua parte</span>
            </p>
            <ul class="statistics__members" data-testid="stats-members">
              @for (m of members(); track m.memberId) {
                <li class="statistics__member" [class.is-archived]="m.isArchived">
                  <span class="statistics__member-name">
                    <app-avatar [name]="m.memberName" [id]="m.memberId" size="sm" />
                    <span>{{ m.memberName }}</span>
                    @if (m.memberId === session.memberId()) {
                      <span class="badge badge--primary" i18n="@@stats.members.badge.self">tu</span>
                    }
                    @if (m.isArchived) {
                      <span class="badge" i18n="@@stats.members.badge.archived">archiviato</span>
                    }
                  </span>
                  <p class="statistics__measure">
                    <span class="muted small" i18n="@@stats.members.paidLabel">Ha pagato</span>
                    <strong class="statistics__amount" data-testid="stats-paid">{{ m.paidCents | money: s.currency }}</strong>
                    <span class="statistics__track" aria-hidden="true">
                      <span class="statistics__bar statistics__bar--paid" [style.width.%]="m.paidPct"></span>
                    </span>
                  </p>
                  <p class="statistics__measure">
                    <span class="muted small" i18n="@@stats.members.shareLabel">La sua parte</span>
                    <strong class="statistics__amount" data-testid="stats-share">{{ m.shareCents | money: s.currency }}</strong>
                    <span class="statistics__track" aria-hidden="true">
                      <span class="statistics__bar statistics__bar--share" [style.width.%]="m.sharePct"></span>
                    </span>
                  </p>
                </li>
              }
            </ul>
          } @else {
            <p class="muted" i18n="@@stats.noExpenses">Nessuna spesa in questo periodo.</p>
          }
        </section>

        <section class="card" aria-labelledby="st-mesi">
          <h2 class="card__title" id="st-mesi" i18n="@@stats.months.title">Andamento per mese</h2>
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
            <caption class="visually-hidden" i18n="@@stats.months.caption">
              Spese ed entrate per mese
            </caption>
            <thead>
              <tr>
                <th scope="col" i18n="@@stats.months.month">Mese</th>
                <th scope="col" class="statistics__num" i18n="@@stats.months.expenses">Spese</th>
                @if (s.incomeCount) {
                  <th scope="col" class="statistics__num" i18n="@@stats.months.income">Entrate</th>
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
          @if (s.entryCount) {
            <p i18n="@@stats.empty.onlyTransfers">In questo periodo ci sono solo rimborsi.</p>
          } @else {
            <p i18n="@@stats.empty.none">Nessun movimento in questo periodo.</p>
          }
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
    { value: 'all', label: $localize`:@@stats.period.all:Tutto` },
    { value: 'year', label: $localize`:@@stats.period.year:Quest'anno` },
    { value: 'month', label: $localize`:@@stats.period.month:Questo mese` },
    { value: 'range', label: $localize`:@@stats.period.range:Intervallo` },
  ];
  protected readonly noCategory = $localize`:@@stats.categories.none:Senza categoria`;

  protected readonly kind = signal<PeriodKind>('all');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly period = computed(() => periodRange(this.kind(), today(), this.from(), this.to()));

  protected readonly stats = signal<Stats | null>(null);
  private readonly loader = new OfflineFirst();
  protected readonly error = this.loader.error;
  /** Le statistiche mostrate sono calcolate dai movimenti salvati sul dispositivo (senza rete). */
  protected readonly fromDevice = this.loader.fromDevice;

  protected readonly periodLabel = computed(() => {
    const { from, to } = this.period();
    if (from && to) {
      return from > to
        ? $localize`:@@stats.period.invalid:La data iniziale viene dopo quella finale.`
        : $localize`:@@stats.period.between:Dal ${formatDay(from)}:from: al ${formatDay(to)}:to:.`;
    }
    if (from) return $localize`:@@stats.period.since:Dal ${formatDay(from)}:from: in poi.`;
    if (to) return $localize`:@@stats.period.until:Fino al ${formatDay(to)}:to:.`;
    return $localize`:@@stats.period.allLabel:Tutti i movimenti del gruppo.`;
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

  load(): Promise<void> {
    // Vale solo l'ultima richiesta: cambiando periodo in fretta una risposta vecchia non sovrascrive quella nuova.
    const groupId = this.session.group()?.groupId ?? '';
    const period = this.period();
    const query = { ...(period.from ? { from: period.from } : {}), ...(period.to ? { to: period.to } : {}) };
    return this.loader.load({
      key: groupId,
      remote: () => unwrap(this.api.client.GET('/api/stats', { params: { query } })),
      // Senza rete le statistiche si calcolano dai movimenti salvati sul dispositivo.
      saved: async () => {
        const saved = await this.store.group(groupId);
        return saved ? { saved, entries: await this.store.entries(groupId) } : null;
      },
      showRemote: (s) => this.stats.set(s),
      showSaved: ({ saved, entries }) => this.stats.set(computeStats(entries, saved.members, saved.me.group.currency, period)),
      clear: () => this.stats.set(null),
      keepOnError: false,
      offlineMessage: $localize`:@@stats.offlineNoData:Per le statistiche serve la rete: su questo dispositivo non ci sono ancora dati salvati.`,
    });
  }

  protected value(e: Event): string {
    return inputValue(e);
  }

  protected spese(n: number): string {
    return plural(n, $localize`:@@stats.count.expenses.one:${n}:count: spesa`, $localize`:@@stats.count.expenses.other:${n}:count: spese`);
  }

  protected entriesLabel(s: Stats): string {
    const parts = [this.spese(s.expenseCount)];
    const income = s.incomeCount;
    const transfers = s.transferCount;
    const total = s.entryCount;
    if (income) {
      parts.push(plural(income, $localize`:@@stats.count.income.one:${income}:count: entrata`, $localize`:@@stats.count.income.other:${income}:count: entrate`));
    }
    if (transfers) {
      parts.push(
        plural(transfers, $localize`:@@stats.count.transfers.one:${transfers}:count: rimborso`, $localize`:@@stats.count.transfers.other:${transfers}:count: rimborsi`),
      );
    }
    const entries = plural(total, $localize`:@@common.count.entries.one:${total}:count: movimento`, $localize`:@@common.count.entries.other:${total}:count: movimenti`);
    return $localize`:@@stats.entriesSummary:${entries}:entries: nel periodo: ${parts.join(', ')}:parts:.`;
  }
}
