import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Balance, type Entry, type EntryType, GroupApi, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { hasOriginal } from '../core/domain/currency';
import { type EntryFilters, filterEntries } from './entry-filter';
import { entryTypeLabel } from '../core/domain/format';
import { OfflineFirst } from '../core/offline/offline-first';
import { OfflineStore } from '../core/offline/offline-store';
import { GroupSession } from '../core/group/session';
import { inputChecked, inputValue } from '../core/ui/ui';
import { Icon, type IconName } from '../shared/icon';
import { InstallCard } from '../shared/install-card';
import { NewsBanner } from './news-banner';
import { NewsTag } from './news-tag';
import { DayPipe, MoneyPipe, MonthPipe } from '../shared/pipes';
import { selfImpact } from '../core/domain/impact';

const PAGE_SIZE = 100;

export interface MonthGroup {
  month: string;
  entries: Entry[];
  expensesCents: number;
}

/** Aggiunge una pagina all'elenco senza duplicati: tra due pagine possono arrivare movimenti nuovi. */
export function mergeById(current: readonly Entry[], page: readonly Entry[]): Entry[] {
  const seen = new Set(current.map((e) => e.id));
  return [...current, ...page.filter((e) => !seen.has(e.id) && seen.add(e.id))];
}

/**
 * Raggruppa per mese. Il totale delle spese viene dal server (/api/entries/monthly-totals, su tutti i
 * movimenti filtrati, non solo le pagine caricate); senza totali si somma quello che c'è.
 */
export function groupByMonth(entries: readonly Entry[], totals: ReadonlyMap<string, number> | null): MonthGroup[] {
  const groups: MonthGroup[] = [];
  for (const e of entries) {
    const month = e.date.slice(0, 7);
    let g = groups[groups.length - 1];
    if (!g || g.month !== month) groups.push((g = { month, entries: [], expensesCents: totals ? (totals.get(month) ?? 0) : 0 }));
    g.entries.push(e);
    if (!totals && e.type === 'expense' && !e.deletedAt) g.expensesCents += e.totalCents;
  }
  return groups;
}

@Component({
  selector: 'app-entry-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, MoneyPipe, MonthPipe, DayPipe, InstallCard, NewsBanner, NewsTag],
  template: `
    <app-install-card />
    <app-news-banner />
    @if (selfBalance(); as b) {
      <a class="summary" routerLink="/saldi" [class.summary--positive]="b.balanceCents > 0" [class.summary--negative]="b.balanceCents < 0">
        <span class="summary__label" i18n="@@entries.list.balance.label">Il tuo saldo</span>
        <span class="summary__amount">{{ b.balanceCents | money: session.currency() : true }}</span>
        <span class="summary__hint">{{ balanceHint(b.balanceCents) }}</span>
        <app-icon name="chevronRight" />
      </a>
    }

    <div class="toolbar">
      <label class="search">
        <app-icon name="search" />
        <span class="visually-hidden" i18n="@@entries.list.search.label">Cerca nei movimenti</span>
        <input
          class="search__input"
          type="search"
          placeholder="Cerca"
          i18n-placeholder="@@entries.list.search.placeholder"
          enterkeyhint="search"
          [value]="q()"
          (input)="setQuery(value($event))"
        />
      </label>
      <button
        type="button"
        class="btn btn--ghost btn--icon-text"
        [attr.aria-expanded]="filtersOpen()"
        aria-controls="filtri"
        (click)="filtersOpen.set(!filtersOpen())"
      >
        <app-icon name="filter" />
        <span i18n="@@entries.list.filters.button">Filtri</span>
        @if (activeFilters()) {
          <span class="badge badge--primary">{{ activeFilters() }}</span>
        }
      </button>
    </div>

    @if (filtersOpen()) {
      <section id="filtri" class="card filters" aria-label="Filtri" i18n-aria-label="@@entries.list.filters.ariaLabel">
        <label class="field">
          <span class="field__label" i18n="@@entries.list.filters.member">Membro</span>
          <select class="input" [value]="memberId()" (change)="memberId.set(value($event))">
            <option value="" i18n="@@entries.list.filters.all">Tutti</option>
            @for (m of session.members(); track m.id) {
              <option [value]="m.id">{{ m.name }}</option>
            }
          </select>
        </label>
        <label class="field">
          <span class="field__label" i18n="@@entries.list.filters.type">Tipo</span>
          <select class="input" [value]="type()" (change)="type.set(asType(value($event)))">
            <option value="" i18n="@@entries.list.filters.all">Tutti</option>
            <option value="expense" i18n="@@entries.list.filters.expenses">Spese</option>
            <option value="transfer" i18n="@@entries.list.filters.transfers">Rimborsi</option>
            <option value="income" i18n="@@entries.list.filters.incomes">Entrate</option>
          </select>
        </label>
        <label class="field">
          <span class="field__label" i18n="@@entries.list.filters.from">Dal</span>
          <input class="input" type="date" [value]="from()" (change)="from.set(value($event))" />
        </label>
        <label class="field">
          <span class="field__label" i18n="@@entries.list.filters.to">Al</span>
          <input class="input" type="date" [value]="to()" (change)="to.set(value($event))" />
        </label>
        <label class="check">
          <input type="checkbox" [checked]="includeDeleted()" (change)="includeDeleted.set(checked($event))" />
          <span i18n="@@entries.list.filters.includeDeleted">Mostra anche gli eliminati</span>
        </label>
        <button type="button" class="btn btn--ghost btn--small" (click)="resetFilters()" i18n="@@entries.list.filters.reset">Azzera filtri</button>
      </section>
    }

    @if (error()) {
      <div class="card stack" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="btn btn--ghost" (click)="load(true)" i18n="@@entries.list.retry">Riprova</button>
      </div>
    }

    @if (loaded() && !entries().length && !error()) {
      <div class="empty">
        <app-icon name="receipt" />
        @if (activeFilters() || q()) {
          <p i18n="@@entries.list.noResults">Nessun movimento corrisponde alla ricerca.</p>
        } @else {
          <p i18n="@@entries.list.empty">Non ci sono ancora movimenti.</p>
          @if (!session.readOnly()) {
            <p class="muted" i18n="@@entries.list.emptyHint">Aggiungi la prima spesa con il pulsante <strong>+</strong>, oppure importa da Tricount.</p>
          }
        }
      </div>
    }

    @for (g of months(); track g.month) {
      <section class="month" [attr.aria-labelledby]="'m-' + g.month">
        <h2 class="month__head" [id]="'m-' + g.month">
          <span>{{ g.month | month }}</span>
          @if (g.expensesCents) {
            <span class="month__total" i18n="@@entries.list.monthExpenses">spese {{ g.expensesCents | money: session.currency() }}</span>
          }
        </h2>
        <ul class="entries">
          @for (e of g.entries; track e.id) {
            <li>
              <a class="entry" [routerLink]="['/movimenti', e.id]" [class.entry--deleted]="!!e.deletedAt">
                <span class="entry__icon" [class]="'entry__icon entry__icon--' + e.type">
                  <app-icon [name]="typeIcon(e.type)" />
                </span>
                <span class="entry__body">
                  <span class="entry__title">{{ e.description }}</span>
                  <span class="entry__meta">
                    <app-news-tag [entryId]="e.id" />
                    {{ subtitle(e) }} · {{ e.date | day: 'short' }}
                    @if (e.deletedAt) {
                      · <span class="badge badge--danger" i18n="@@entries.list.deleted">eliminato</span>
                    }
                  </span>
                </span>
                <span class="entry__amounts">
                  <span class="entry__amount">{{ e.totalCents | money: session.currency() }}</span>
                  @if (hasOriginal(e)) {
                    <span class="entry__original">{{ e.originalTotalCents | money: e.originalCurrency }}</span>
                  }
                  @if (selfImpact(e); as s) {
                    <span class="entry__mine" [class.is-positive]="s.positive">{{ s.text }}</span>
                  }
                </span>
              </a>
            </li>
          }
        </ul>
      </section>
    }

    @if (hasMore()) {
      <button type="button" class="btn btn--ghost btn--block" [disabled]="loading()" (click)="load(false)">
        {{ loadMoreLabel() }}
      </button>
    }
    @if (loading() && !entries().length) {
      <p class="muted center" role="status" i18n="@@entries.list.loading">Caricamento…</p>
    }

    @if (!session.readOnly() && !offline()) {
      <a class="fab" routerLink="/movimenti/nuovo" aria-label="Nuovo movimento" i18n-aria-label="@@entries.list.new.ariaLabel">
        <app-icon name="plus" />
        <span class="fab__label" i18n="@@entries.list.new.label">Nuovo</span>
      </a>
    } @else if (!session.readOnly()) {
      <button type="button" class="fab" disabled aria-label="Nuovo movimento" i18n-aria-label="@@entries.list.new.ariaLabel" aria-describedby="offline-banner">
        <app-icon name="plus" />
        <span class="fab__label" i18n="@@entries.list.new.label">Nuovo</span>
      </button>
    }
  `,
})
export class EntryListPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly store = inject(OfflineStore);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly value = inputValue;
  protected readonly checked = inputChecked;
  protected readonly hasOriginal = hasOriginal;

  protected readonly q = signal('');
  private readonly debouncedQ = signal('');
  protected readonly memberId = signal('');
  protected readonly type = signal<EntryType | ''>('');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly includeDeleted = signal(false);
  protected readonly filtersOpen = signal(false);

  protected readonly entries = signal<Entry[]>([]);
  protected readonly total = signal(0);
  private readonly loader = new OfflineFirst();
  protected readonly loading = this.loader.loading;
  protected readonly loaded = signal(false);
  protected readonly error = this.loader.error;
  private readonly balances = signal<Balance[]>([]);
  private page = 1;
  private debounce: ReturnType<typeof setTimeout> | undefined;

  protected readonly hasMore = computed(() => this.entries().length < this.total());
  protected readonly activeFilters = computed(
    () => [this.memberId(), this.type(), this.from(), this.to()].filter(Boolean).length + (this.includeDeleted() ? 1 : 0),
  );
  protected readonly selfBalance = computed(() => {
    const id = this.session.memberId();
    return id ? (this.balances().find((b) => b.memberId === id) ?? null) : null;
  });

  private readonly monthlyTotals = signal<ReadonlyMap<string, number> | null>(null);
  protected readonly months = computed<MonthGroup[]>(() => groupByMonth(this.entries(), this.monthlyTotals()));

  constructor() {
    effect(() => {
      // Ricarica quando cambiano filtri, gruppo o dati.
      this.debouncedQ();
      this.memberId();
      this.type();
      this.from();
      this.to();
      this.includeDeleted();
      this.session.version();
      this.session.group();
      untracked(() => void this.load(true));
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(this.debounce));
  }

  protected setQuery(v: string): void {
    this.q.set(v);
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.debouncedQ.set(v.trim()), 250);
  }

  protected resetFilters(): void {
    this.memberId.set('');
    this.type.set('');
    this.from.set('');
    this.to.set('');
    this.includeDeleted.set(false);
  }

  protected asType(v: string): EntryType | '' {
    return v === 'expense' || v === 'transfer' || v === 'income' ? v : '';
  }

  load(reset: boolean): Promise<void> {
    if (reset) this.page = 1;
    const groupId = this.session.group()?.groupId ?? '';
    const filters: EntryFilters = {
      q: this.debouncedQ() || undefined,
      memberId: this.memberId() || undefined,
      type: this.type() || undefined,
      from: this.from() || undefined,
      to: this.to() || undefined,
      includeDeleted: this.includeDeleted() || undefined,
    };
    // Prima i dati salvati sul dispositivo (all'apertura e al cambio di gruppo), poi la rete li aggiorna.
    // Senza rete: movimenti dell'ultima sincronizzazione, con ricerca e filtri applicati sul dispositivo.
    return this.loader.load({
      key: groupId,
      preview: reset,
      remote: () =>
        Promise.all([
          unwrap(this.api.client.GET('/api/entries', { params: { query: { ...filters, page: this.page, pageSize: PAGE_SIZE } } })),
          reset && this.session.memberId() ? unwrap(this.api.client.GET('/api/balances')).then((b) => b.balances) : Promise.resolve(null),
          // Totali del mese su tutti i movimenti filtrati (l'elenco è paginato). Se falliscono si somma la pagina.
          reset
            ? unwrap(this.api.client.GET('/api/entries/monthly-totals', { params: { query: filters } })).then(
                (t) => new Map(t.map((m) => [m.month, m.expensesCents])),
                () => null,
              )
            : Promise.resolve(undefined),
        ]),
      saved: async () => {
        const [saved, entries] = await Promise.all([this.store.group(groupId), this.store.entries(groupId)]);
        return saved ? { saved, entries } : null;
      },
      showRemote: ([result, balances, totals]) => {
        this.entries.set(reset ? result.items : mergeById(this.entries(), result.items));
        if (totals !== undefined) this.monthlyTotals.set(totals);
        this.total.set(result.totalCount);
        if (balances) this.balances.set(balances);
        this.page += 1;
        this.loaded.set(true);
      },
      showSaved: ({ saved, entries }) => {
        const list = filterEntries(entries, filters);
        this.entries.set(list);
        this.total.set(list.length);
        // Tutti i movimenti sono sul dispositivo: i totali del mese si sommano qui.
        this.monthlyTotals.set(null);
        this.balances.set(saved.balances);
        this.loaded.set(true);
      },
      clear: () => {
        this.entries.set([]);
        this.total.set(0);
        this.balances.set([]);
        this.loaded.set(false);
      },
    });
  }

  protected typeIcon(type: EntryType): IconName {
    return type === 'transfer' ? 'transfer' : type === 'income' ? 'income' : 'receipt';
  }

  protected subtitle(e: Entry): string {
    const me = this.session.memberId();
    const you = $localize`:@@entries.list.youObject:te`;
    const payer = e.paidById === me ? you : e.paidByName;
    if (e.type === 'transfer') {
      const from = e.paidById === me ? $localize`:@@entries.list.youSubject:tu` : e.paidByName;
      const to = e.shares.map((s) => (s.memberId === me ? you : s.memberName)).join(', ');
      return `${from} → ${to}`;
    }
    if (e.type === 'income') return $localize`:@@entries.list.receivedFrom:${entryTypeLabel('income')}:type: · ricevuta da ${payer}:payer:`;
    return $localize`:@@entries.list.paidBy:pagato da ${payer}:payer:`;
  }

  protected balanceHint(cents: number): string {
    if (cents > 0) return $localize`:@@entries.list.balance.owed:ti devono`;
    if (cents < 0) return $localize`:@@entries.list.balance.owe:devi dare`;
    return $localize`:@@entries.list.balance.even:sei in pari`;
  }

  protected loadMoreLabel(): string {
    return this.loading() ? $localize`:@@entries.list.loading:Caricamento…` : $localize`:@@entries.list.loadMore:Carica altri`;
  }

  /** Effetto del movimento sul proprio saldo, per la colonna di destra. */
  protected selfImpact(e: Entry): { text: string; positive: boolean } | null {
    return selfImpact(e, this.session.memberId(), this.session.currency());
  }
}
