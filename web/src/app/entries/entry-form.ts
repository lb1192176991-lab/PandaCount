import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiError, type Entry, type EntryType, GroupApi, type Member, type Schemas, unwrap } from '../core/http/api';
import { convertTotal, hasOriginal, normalizeCurrency, parseRate, rateFromApi, rateToInput } from '../core/domain/currency';
import { plural, today } from '../core/domain/format';
import { MAX_AMOUNT_CENTS, centsToInput, formatCents, parseAmount, parseCents } from '../core/domain/money';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { type SplitMode, previewSplit, serverOrder } from '../core/domain/split';
import { OFFLINE_HINT, Toasts, inputChecked, inputValue } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';

interface ParticipantState {
  on: boolean;
  amount: string;
  weight: number;
}

const MAX_WEIGHT = 1_000_000;
/** `code` del 409 quando il movimento è cambiato dopo l'apertura del form (ProblemCodes sul server). */
export const ENTRY_CONFLICT = 'entry_conflict';

@Component({
  selector: 'app-entry-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar],
  template: `
    <a class="back" [routerLink]="id() ? ['/movimenti', id()] : '/movimenti'"><app-icon name="chevronLeft" /> Annulla</a>
    <h1 class="page__title">{{ id() ? 'Modifica movimento' : 'Nuovo movimento' }}</h1>

    @if (session.readOnly()) {
      <p class="card" role="alert">Il gruppo è archiviato: non si possono aggiungere o modificare movimenti.</p>
    } @else if (loadError()) {
      <p class="card" role="alert">{{ loadError() }}</p>
    } @else if (!ready() && session.loadState() === 'error') {
      <div class="card stack" role="alert">
        <p>{{ session.loadError() }}</p>
        <button type="button" class="btn btn--ghost" (click)="retry()">Riprova</button>
      </div>
    } @else if (!ready() && session.loadState() === 'loaded' && !session.activeMembers().length) {
      <div class="empty">
        <app-icon name="group" />
        <p>Il gruppo non ha ancora membri.</p>
        <p class="muted">Aggiungi prima un membro, poi potrai inserire i movimenti.</p>
        <a class="btn btn--primary" routerLink="/membri">Aggiungi un membro</a>
      </div>
    } @else if (ready()) {
      <form class="form" novalidate (submit)="save($event)">
        <div class="segmented segmented--full" role="radiogroup" aria-label="Tipo di movimento">
          @for (t of types; track t.value) {
            <button type="button" role="radio" class="segmented__item" [attr.aria-checked]="type() === t.value" (click)="setType(t.value)">
              <app-icon [name]="t.icon" /> <span>{{ t.label }}</span>
            </button>
          }
        </div>

        <label class="field">
          <span class="field__label">Descrizione</span>
          <input
            class="input"
            maxlength="500"
            required
            [placeholder]="type() === 'transfer' ? 'Rimborso' : type() === 'income' ? 'Es. caparra restituita' : 'Es. cena, spesa, benzina'"
            [value]="description()"
            (input)="description.set(value($event))"
            [attr.aria-invalid]="touched() && !description().trim()"
          />
        </label>

        <div class="grid-2">
          <label class="field">
            <span class="field__label">Importo ({{ displayCurrency() }})</span>
            <input
              class="input input--amount"
              inputmode="decimal"
              autocomplete="off"
              placeholder="0,00"
              [value]="amountText()"
              (input)="setAmountText(value($event))"
              [attr.aria-invalid]="touched() && totalCents() === null"
              aria-describedby="amount-help"
            />
            <span id="amount-help" class="field__help" [class.field__help--error]="amountText() !== '' && totalCents() === null">
              @if (amountText() !== '' && amountError(); as err) {
                {{ err }}
              } @else if (convertedText(); as converted) {
                <span data-testid="converted">= {{ converted }}</span> nei saldi del gruppo
              } @else {
                Es. 12,50
              }
            </span>
          </label>
          <label class="field">
            <span class="field__label">Data</span>
            <input class="input" type="date" required [value]="date()" (change)="date.set(value($event))" />
          </label>
        </div>

        <div class="grid-2">
          <label class="field">
            <span class="field__label">Valuta</span>
            <input
              class="input"
              list="currencies"
              maxlength="3"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              [value]="currencyText()"
              (input)="setCurrency(value($event))"
              [attr.aria-invalid]="!!currencyError()"
              aria-describedby="currency-help"
            />
            <datalist id="currencies">
              @for (c of currencyOptions(); track c) {
                <option [value]="c"></option>
              }
            </datalist>
            <span id="currency-help" class="field__help" [class.field__help--error]="!!currencyError()">
              @if (currencyError()) {
                {{ currencyError() }}
              } @else if (foreignCurrency()) {
                Saldi e quote restano in {{ session.currency() }}, convertiti con il cambio.
              } @else {
                {{ session.currency() }} è la valuta del gruppo. Per una spesa in un'altra valuta scrivi il codice, es. USD.
              }
            </span>
          </label>
          @if (foreignCurrency(); as fc) {
            <label class="field">
              <span class="field__label">Cambio: 1 {{ fc }} in {{ session.currency() }}</span>
              <input
                class="input input--amount"
                inputmode="decimal"
                autocomplete="off"
                placeholder="0,0000"
                [value]="rateText()"
                (input)="setRate(value($event))"
                [attr.aria-invalid]="(touched() || rateText() !== '') && !rate()"
                aria-describedby="rate-help"
              />
              <span id="rate-help" class="field__help" [class.field__help--error]="rateText() !== '' && !rate()">
                @if (rateText() !== '' && rateError(); as err) {
                  {{ err }}
                } @else if (rateFromHistory()) {
                  Ultimo cambio usato per {{ fc }}: controlla che valga ancora.
                } @else {
                  Quanto vale 1 {{ fc }} in {{ session.currency() }}, es. 0,9225.
                }
              </span>
            </label>
          }
        </div>

        <div class="grid-2">
          <label class="field">
            <span class="field__label">{{ payerLabel() }}</span>
            <select class="input" [value]="paidById()" (change)="paidById.set(value($event))">
              @for (m of members(); track m.id) {
                <option [value]="m.id" [selected]="m.id === paidById()">{{ m.name }}{{ m.id === session.memberId() ? ' (tu)' : '' }}</option>
              }
            </select>
          </label>
          @if (simpleTransfer()) {
            <label class="field">
              <span class="field__label">A</span>
              <select class="input" [value]="transferTo()" (change)="transferTo.set(value($event))">
                <option value="" disabled [selected]="!transferTo()">Scegli…</option>
                @for (m of members(); track m.id) {
                  @if (m.id !== paidById()) {
                    <option [value]="m.id" [selected]="m.id === transferTo()">{{ m.name }}{{ m.id === session.memberId() ? ' (tu)' : '' }}</option>
                  }
                }
              </select>
            </label>
          } @else {
            <label class="field">
              <span class="field__label">Categoria <span class="muted">(facoltativa)</span></span>
              <input class="input" list="categories" maxlength="100" [value]="category()" (input)="category.set(value($event))" />
              <datalist id="categories">
                @for (c of categories(); track c) {
                  <option [value]="c"></option>
                }
              </datalist>
            </label>
          }
        </div>

        @if (!simpleTransfer()) {
          <fieldset class="split">
            <legend class="split__legend">{{ sharesLabel() }}</legend>
            <div class="segmented segmented--full" role="radiogroup" aria-label="Modalità di divisione">
              @for (m of modes; track m.value) {
                <button type="button" role="radio" class="segmented__item" [attr.aria-checked]="mode() === m.value" (click)="setMode(m.value)">
                  {{ m.label }}
                </button>
              }
            </div>
            <div class="split__tools">
              <span class="muted small">{{ includedCount() }} di {{ members().length }} selezionati</span>
              <button type="button" class="btn btn--small btn--ghost" (click)="setAll(includedCount() !== members().length)">
                {{ includedCount() === members().length ? 'Nessuno' : 'Tutti' }}
              </button>
            </div>
            <ul class="participants">
              @for (m of orderedMembers(); track m.id) {
                @let p = state()[m.id];
                <li class="participant" [class.is-off]="!p?.on">
                  <label class="participant__who">
                    <input type="checkbox" [checked]="p?.on" (change)="toggle(m.id, checked($event))" />
                    <app-avatar [name]="m.name" [id]="m.id" size="sm" />
                    <span class="participant__name">{{ m.name }}</span>
                  </label>
                  @if (p?.on) {
                    @switch (mode()) {
                      @case ('exact') {
                        <input
                          class="input input--small input--amount"
                          inputmode="decimal"
                          autocomplete="off"
                          placeholder="0,00"
                          [attr.aria-label]="'Quota di ' + m.name"
                          [value]="p.amount"
                          (input)="setAmount(m.id, value($event))"
                          [attr.aria-invalid]="p.amount !== '' && parse(p.amount) === null"
                        />
                      }
                      @case ('weights') {
                        <span class="stepper" role="group" [attr.aria-label]="'Quote di ' + m.name">
                          <button type="button" class="stepper__btn" aria-label="Una quota in meno" [disabled]="p.weight <= 1" (click)="setWeight(m.id, p.weight - 1)">−</button>
                          <input
                            class="stepper__value"
                            inputmode="numeric"
                            [attr.aria-label]="'Numero di quote di ' + m.name"
                            [value]="p.weight"
                            (change)="weightInput(m.id, $event)"
                          />
                          <button type="button" class="stepper__btn" aria-label="Una quota in più" (click)="setWeight(m.id, p.weight + 1)">+</button>
                        </span>
                        <span class="participant__amount">{{ amountFor(m.id) }}</span>
                      }
                      @default {
                        <span class="participant__amount">{{ amountFor(m.id) }}</span>
                      }
                    }
                  }
                </li>
              }
            </ul>
            @if (mode() === 'exact' && manualShares()) {
              <button type="button" class="btn btn--small btn--ghost" (click)="resetExact()">Dividi in parti uguali</button>
            }
          </fieldset>
        }

        @if (conflict()) {
          <div class="card stack conflict" role="alert">
            <p class="banner banner--danger">
              <app-icon name="alert" />
              <span>
                Qualcun altro ha modificato questo movimento mentre lo stavi modificando. Puoi ricaricarlo per vedere com'è adesso,
                oppure salvare la tua versione sopra la sua.
              </span>
            </p>
            <div class="row">
              <button type="button" class="btn btn--small btn--ghost" [disabled]="saving() || offline()" (click)="reloadEntry()">
                Ricarica (perdi le tue modifiche)
              </button>
              <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="saving() || offline()" (click)="overwrite()">
                Sovrascrivi comunque
              </button>
            </div>
          </div>
        }

        @if (serverError()) {
          <p class="banner banner--danger" role="alert"><app-icon name="alert" /> {{ serverError() }}</p>
        }

        <div class="form__footer">
          <div class="remainder" [class]="'remainder remainder--' + remainder().tone" role="status" aria-live="polite">
            <span class="remainder__main">{{ remainder().main }}</span>
            @if (remainder().sub) {
              <span class="remainder__sub">{{ remainder().sub }}</span>
            }
          </div>
          <button type="submit" class="btn btn--primary btn--large" [disabled]="saving() || offline()">
            {{ saving() ? 'Salvataggio…' : id() ? 'Salva modifiche' : 'Aggiungi' }}
          </button>
          @if (offline()) {
            <p class="muted small" role="note">{{ offlineHint }} Quello che hai scritto resta qui.</p>
          }
        </div>
      </form>
    } @else {
      <p class="muted center" role="status">Caricamento…</p>
    }
  `,
})
export class EntryFormPage {
  /** Id del movimento da modificare (rotta movimenti/:id/modifica). */
  readonly id = input<string>();
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;
  protected readonly checked = inputChecked;
  protected readonly parse = parseCents;

  protected readonly types: { value: EntryType; label: string; icon: 'receipt' | 'transfer' | 'income' }[] = [
    { value: 'expense', label: 'Spesa', icon: 'receipt' },
    { value: 'transfer', label: 'Rimborso', icon: 'transfer' },
    { value: 'income', label: 'Entrata', icon: 'income' },
  ];
  protected readonly modes: { value: SplitMode; label: string }[] = [
    { value: 'equal', label: 'In parti uguali' },
    { value: 'exact', label: 'Importi' },
    { value: 'weights', label: 'Quote' },
  ];

  protected readonly type = signal<EntryType>('expense');
  protected readonly description = signal('');
  protected readonly amountText = signal('');
  protected readonly date = signal(today());
  protected readonly category = signal('');
  protected readonly paidById = signal('');
  protected readonly transferTo = signal('');
  protected readonly mode = signal<SplitMode>('equal');
  protected readonly state = signal<Record<string, ParticipantState>>({});
  /** Trasferimento con più destinatari (es. importato): si usa l'elenco delle quote. */
  private readonly multiTransfer = signal(false);
  private readonly original = signal<Entry | null>(null);
  protected readonly categories = signal<string[]>([]);

  /** Valuta scritta nel form: quella del gruppo, oppure un codice ISO diverso (movimento in valuta estera). */
  protected readonly currencyText = signal('');
  protected readonly rateText = signal('');
  /** Valute estere già usate nel gruppo con l'ultimo cambio (GET /api/entries/currencies). */
  private readonly usedCurrencies = signal<Schemas['EntryCurrencyDto'][]>([]);
  /** Il cambio nel campo l'ha messo il form (ultimo usato, o quello salvato): cambiando valuta si sostituisce. */
  private rateAuto = true;
  /** Il cambio mostrato è l'ultimo usato per quella valuta: il form invita a controllarlo. */
  protected readonly rateFromHistory = signal(false);

  /**
   * L'utente ha scritto a mano almeno una quota in modalità «Importi» (o il movimento salvato era già a importi
   * esatti): da quel momento le quote non si ricalcolano più da sole.
   */
  protected readonly manualShares = signal(false);
  /** Il salvataggio è stato rifiutato perché il movimento è cambiato nel frattempo (409 entry_conflict). */
  protected readonly conflict = signal(false);

  protected readonly ready = signal(false);
  protected readonly loadError = signal('');
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = OFFLINE_HINT;
  protected readonly serverError = signal('');
  protected readonly saving = signal(false);
  protected readonly touched = signal(false);

  protected readonly totalCents = computed(() => parseCents(this.amountText()));
  protected readonly amountError = computed(() => parseAmount(this.amountText()).error ?? '');
  protected readonly simpleTransfer = computed(() => this.type() === 'transfer' && !this.multiTransfer());

  /** Codice della valuta estera, o null se il movimento è nella valuta del gruppo (o il codice non è valido). */
  protected readonly foreignCurrency = computed(() => {
    const code = normalizeCurrency(this.currencyText());
    return code && code !== this.session.currency().toUpperCase() ? code : null;
  });
  protected readonly currencyError = computed(() =>
    this.currencyText().trim() !== '' && !normalizeCurrency(this.currencyText()) ? 'La valuta è un codice di tre lettere, es. USD.' : '',
  );
  /** Valuta in cui si scrivono totale e quote. */
  protected readonly displayCurrency = computed(() => this.foreignCurrency() ?? this.session.currency());
  protected readonly currencyOptions = computed(() => {
    const group = this.session.currency();
    return [group, ...this.usedCurrencies().map((c) => c.currency).filter((c) => c !== group)];
  });
  protected readonly rate = computed(() => (this.foreignCurrency() ? parseRate(this.rateText()).rate : null));
  protected readonly rateError = computed(() => parseRate(this.rateText()).error ?? '');
  /** Totale nella valuta del gruppo come lo calcolerà il server; null se non c'è valuta estera o manca un dato. */
  protected readonly convertedCents = computed(() => {
    const total = this.totalCents();
    const rate = this.rate();
    return total === null || !rate ? null : convertTotal(total, rate);
  });
  protected readonly convertedText = computed(() => {
    const cents = this.convertedCents();
    return cents === null ? '' : formatCents(cents, this.session.currency());
  });

  /** Membri attivi più gli archiviati già presenti nel movimento che si modifica. */
  protected readonly members = computed<Member[]>(() => {
    const e = this.original();
    const involved = new Set(e ? [e.paidById, ...e.shares.map((s) => s.memberId)] : []);
    return this.session.members().filter((m) => !m.isArchived || involved.has(m.id));
  });
  protected readonly orderedMembers = computed(() => serverOrder(this.members()));
  protected readonly includedCount = computed(() => this.members().filter((m) => this.state()[m.id]?.on).length);

  protected readonly preview = computed(() => {
    const total = this.totalCents() ?? 0;
    const st = this.state();
    const participants = this.members()
      .filter((m) => st[m.id]?.on)
      .map((m) => ({ id: m.id, name: m.name, amountCents: parseCents(st[m.id].amount) ?? 0, weight: st[m.id].weight }));
    return previewSplit(this.mode(), total, participants);
  });

  protected readonly remainder = computed<{ main: string; sub: string; tone: 'ok' | 'warn' | 'error' | 'neutral' }>(() => {
    const total = this.totalCents();
    const cur = this.displayCurrency();
    if (total === null) return { main: 'Inserisci l\'importo', sub: '', tone: 'neutral' };
    if (this.simpleTransfer()) {
      const to = this.members().find((m) => m.id === this.transferTo());
      const from = this.members().find((m) => m.id === this.paidById());
      return to && from
        ? { main: `${from.name} dà ${formatCents(total, cur)} a ${to.name}`, sub: '', tone: 'ok' }
        : { main: 'Scegli a chi vanno i soldi', sub: '', tone: 'warn' };
    }
    const p = this.preview();
    const n = p.lines.length;
    if (n === 0) return { main: 'Scegli almeno una persona', sub: '', tone: 'warn' };
    const people = plural(n, 'persona', 'persone');
    if (this.mode() === 'exact') {
      const left = p.unassignedCents;
      if (left === 0) return { main: 'Tutto assegnato', sub: `${formatCents(total, cur)} tra ${people}`, tone: 'ok' };
      return left > 0
        ? { main: `Da assegnare: ${formatCents(left, cur)}`, sub: `Assegnati ${formatCents(total - left, cur)} su ${formatCents(total, cur)}`, tone: 'error' }
        : { main: `Assegnati ${formatCents(-left, cur)} in più`, sub: `Il totale è ${formatCents(total, cur)}`, tone: 'error' };
    }
    const names = p.roundingMemberIds.map((id) => this.members().find((m) => m.id === id)?.name ?? '');
    const rest = p.roundingCents
      ? `Resto di ${p.roundingCents} cent: +1 cent a ${names.join(', ')}`
      : 'Nessun resto da assegnare';
    if (this.mode() === 'equal') {
      const base = Math.trunc(total / n);
      return { main: `${formatCents(base, cur)} a testa · ${people}`, sub: rest, tone: 'ok' };
    }
    const weights = this.members().filter((m) => this.state()[m.id]?.on).reduce((acc, m) => acc + this.state()[m.id].weight, 0);
    return { main: `${plural(weights, 'quota', 'quote')} tra ${people}`, sub: rest, tone: 'ok' };
  });

  constructor() {
    effect(() => {
      const id = this.id();
      const members = this.session.members();
      if (this.session.loadState() !== 'loaded' || !members.length || untracked(() => this.ready())) return;
      untracked(() => void this.init(id));
    });
  }

  protected retry(): void {
    this.session.refresh().catch(() => undefined);
  }

  private async init(id: string | undefined): Promise<void> {
    try {
      void unwrap(this.api.client.GET('/api/entries/categories'))
        .then((c) => this.categories.set(c))
        .catch(() => undefined);
      void unwrap(this.api.client.GET('/api/entries/currencies'))
        .then((c) => {
          this.usedCurrencies.set(c);
          // La valuta è stata scritta prima che arrivasse l'elenco: il cambio si precompila adesso.
          if (this.foreignCurrency() && this.rateText() === '') this.prefillRate();
        })
        .catch(() => undefined);
      this.currencyText.set(this.session.currency());
      if (id) {
        const e = await unwrap(this.api.client.GET('/api/entries/{id}', { params: { path: { id } } }));
        if (e.deletedAt) throw new Error('Il movimento è stato eliminato: ripristinalo prima di modificarlo.');
        this.original.set(e);
        this.fill(e);
      } else {
        const self = this.session.self();
        const active = this.session.activeMembers();
        this.paidById.set(self && !self.isArchived ? self.id : (serverOrder(active)[0]?.id ?? ''));
        this.state.set(Object.fromEntries(active.map((m) => [m.id, { on: true, amount: '', weight: 1 }])));
      }
      this.ready.set(true);
    } catch (e) {
      this.loadError.set(e instanceof Error ? e.message : 'Errore.');
    }
  }

  private fill(e: Entry): void {
    // Movimento in valuta estera: nel form tornano totale e quote ORIGINALI, con valuta e cambio salvati, così
    // salvare senza cambiare nulla fa ricalcolare al server gli stessi identici importi.
    const savedRate = hasOriginal(e) ? rateFromApi(e.exchangeRate) : null;
    const foreign = hasOriginal(e) && savedRate ? e : null;
    const total = foreign ? foreign.originalTotalCents : e.totalCents;
    this.currencyText.set(foreign ? foreign.originalCurrency : this.session.currency());
    this.rateText.set(savedRate && foreign ? rateToInput(savedRate) : '');
    this.rateAuto = true;
    this.rateFromHistory.set(false);
    this.type.set(e.type);
    this.description.set(e.description);
    this.amountText.set(centsToInput(total));
    this.date.set(e.date);
    this.category.set(e.category ?? '');
    this.paidById.set(e.paidById);
    const shares = new Map(e.shares.map((s) => [s.memberId, foreign ? (s.originalAmountCents ?? s.amountCents) : s.amountCents]));
    this.multiTransfer.set(false);
    this.transferTo.set('');
    if (e.type === 'transfer' && e.shares.length === 1) {
      this.transferTo.set(e.shares[0].memberId);
    } else if (e.type === 'transfer') {
      this.multiTransfer.set(true);
    }
    const st: Record<string, ParticipantState> = {};
    for (const m of this.members()) {
      const amount = shares.get(m.id);
      st[m.id] = { on: amount !== undefined, amount: amount !== undefined ? centsToInput(amount) : '', weight: 1 };
    }
    this.state.set(st);
    // Se gli importi sono esattamente quelli di una divisione in parti uguali, si riapre in quella modalità.
    const participants = this.members().filter((m) => shares.has(m.id));
    const equal = previewSplit('equal', total, participants);
    const isEqual = equal.lines.every((l) => shares.get(l.memberId) === l.amountCents);
    this.mode.set(isEqual && participants.length > 0 && e.type !== 'transfer' ? 'equal' : 'exact');
    // Un movimento salvato con importi esatti resta com'è: le sue quote valgono come scritte a mano.
    this.manualShares.set(this.mode() === 'exact');
  }

  protected setAmountText(text: string): void {
    this.amountText.set(text);
    this.prefillExact();
  }

  protected setMode(mode: SplitMode): void {
    this.mode.set(mode);
    this.prefillExact();
  }

  /**
   * Modalità «Importi»: finché nessuna quota è stata scritta a mano i campi mostrano la divisione in parti
   * uguali del totale tra i selezionati, con lo stesso calcolo e lo stesso resto di «In parti uguali»
   * (previewSplit: ordine del server). Si richiama entrando nella modalità e quando cambiano il totale o i
   * selezionati; dopo la prima modifica a mano non tocca più nulla.
   */
  private prefillExact(): void {
    if (this.mode() !== 'exact' || this.manualShares()) return;
    const total = this.totalCents();
    const st = this.state();
    const included = this.members().filter((m) => st[m.id]?.on);
    const lines = total && included.length ? previewSplit('equal', total, included).lines : [];
    const amounts = new Map(lines.map((l) => [l.memberId, centsToInput(l.amountCents)]));
    this.state.set(Object.fromEntries(Object.entries(st).map(([id, p]) => [id, { ...p, amount: amounts.get(id) ?? '' }])));
  }

  /** «Dividi in parti uguali»: butta le quote scritte a mano e torna alla precompilazione automatica. */
  protected resetExact(): void {
    this.manualShares.set(false);
    this.prefillExact();
  }

  protected setCurrency(text: string): void {
    const before = this.foreignCurrency();
    this.currencyText.set(text.toUpperCase());
    if (this.foreignCurrency() !== before && (this.rateAuto || this.rateText() === '')) this.prefillRate();
  }

  /** Cambio precompilato con l'ultimo usato per la valuta scelta (vuoto se non è mai stata usata). */
  private prefillRate(): void {
    const code = this.foreignCurrency();
    const last = code ? rateFromApi(this.usedCurrencies().find((c) => c.currency === code)?.exchangeRate) : null;
    this.rateText.set(last ? rateToInput(last) : '');
    this.rateAuto = true;
    this.rateFromHistory.set(last !== null);
  }

  protected setRate(text: string): void {
    this.rateText.set(text);
    this.rateAuto = false;
    this.rateFromHistory.set(false);
  }

  protected payerLabel(): string {
    return this.type() === 'transfer' ? 'Da' : this.type() === 'income' ? 'Ricevuta da' : 'Pagato da';
  }

  protected sharesLabel(): string {
    return this.type() === 'income' ? 'Spetta a' : this.type() === 'transfer' ? 'A' : 'Diviso tra';
  }

  protected setType(t: EntryType): void {
    this.type.set(t);
    if (t === 'transfer' && !this.description().trim()) this.description.set('Rimborso');
    if (t !== 'transfer' && this.description() === 'Rimborso') this.description.set('');
  }

  protected amountFor(memberId: string): string {
    const line = this.preview().lines.find((l) => l.memberId === memberId);
    return line ? formatCents(line.amountCents, this.displayCurrency()) : '';
  }

  protected toggle(memberId: string, on: boolean): void {
    this.state.update((s) => ({ ...s, [memberId]: { ...(s[memberId] ?? { amount: '', weight: 1 }), on } }));
    this.prefillExact();
  }

  protected setAll(on: boolean): void {
    this.state.update((s) => Object.fromEntries(this.members().map((m) => [m.id, { ...(s[m.id] ?? { amount: '', weight: 1 }), on }])));
    this.prefillExact();
  }

  protected setAmount(memberId: string, amount: string): void {
    this.manualShares.set(true);
    this.state.update((s) => ({ ...s, [memberId]: { ...s[memberId], amount } }));
  }

  protected setWeight(memberId: string, weight: number): void {
    const w = Math.min(MAX_WEIGHT, Math.max(1, Number.isInteger(weight) ? weight : 1));
    this.state.update((s) => ({ ...s, [memberId]: { ...s[memberId], weight: w } }));
  }

  protected toInt(v: string): number {
    return /^\d+$/.test(v.trim()) ? Number(v.trim()) : 1;
  }

  /**
   * Quote scritte a mano: si normalizzano (minimo 1) e il campo mostra il valore usato davvero. Serve
   * riscriverlo: se il valore normalizzato è uguale al precedente (es. 1 → "0" → 1) il binding [value] non
   * cambia e il campo resterebbe "0".
   */
  protected weightInput(memberId: string, e: Event): void {
    const input = e.target as HTMLInputElement;
    this.setWeight(memberId, this.toInt(input.value));
    input.value = String(this.state()[memberId]?.weight ?? 1);
  }

  /** Corpo della richiesta, o il primo errore da mostrare. */
  private buildRequest(overwrite: boolean): Schemas['EntryRequest'] | string {
    const total = this.totalCents();
    if (!this.description().trim()) return 'Scrivi una descrizione.';
    if (total === null) return this.amountError() || 'Importo non valido.';
    if (total === 0) return 'L\'importo deve essere maggiore di zero.';
    if (!this.paidById()) return 'Scegli chi ha pagato.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.date())) return 'Scegli una data.';
    if (this.currencyError()) return this.currencyError();
    const foreign = this.foreignCurrency();
    const rate = this.rate();
    if (foreign && !rate) return this.rateError() || 'Cambio non valido.';
    if (foreign && rate && convertTotal(total, rate) > MAX_AMOUNT_CENTS) {
      return `Importo convertito troppo grande: il massimo è ${formatCents(MAX_AMOUNT_CENTS, this.session.currency())}.`;
    }
    const base = {
      date: this.date(),
      type: this.type(),
      description: this.description().trim(),
      paidById: this.paidById(),
      totalCents: total,
      category: this.simpleTransfer() ? (this.original()?.category ?? null) : this.category().trim() || null,
      // Con la valuta estera totale e quote esatte sono nella valuta originale: li converte il server.
      // Il cambio viaggia come numero JSON: ha al massimo 15 cifre significative, quindi arriva identico.
      ...(foreign && rate ? { originalCurrency: foreign, exchangeRate: Number(rate.text) } : {}),
      // In modifica: il server rifiuta con 409 se il movimento è cambiato da quando è stato aperto.
      ...(this.id() && !overwrite && this.original()?.version ? { expectedVersion: this.original()?.version } : {}),
    };
    if (this.simpleTransfer()) {
      if (!this.transferTo()) return 'Scegli a chi vanno i soldi.';
      return { ...base, splitMode: 'exact', shares: [{ memberId: this.transferTo(), amountCents: total }] };
    }
    const st = this.state();
    const included = this.members().filter((m) => st[m.id]?.on);
    if (!included.length) return 'Scegli almeno una persona.';
    switch (this.mode()) {
      case 'equal':
        return { ...base, splitMode: 'equal', shares: included.map((m) => ({ memberId: m.id })) };
      case 'weights':
        return { ...base, splitMode: 'weights', shares: included.map((m) => ({ memberId: m.id, weight: st[m.id].weight })) };
      case 'exact': {
        const shares = included.map((m) => ({ memberId: m.id, amountCents: parseCents(st[m.id].amount || '0') }));
        if (shares.some((s) => s.amountCents === null)) return 'Una delle quote non è un importo valido.';
        if (this.preview().unassignedCents !== 0) return 'La somma delle quote deve essere uguale al totale.';
        return { ...base, splitMode: 'exact', shares: shares.map((s) => ({ memberId: s.memberId, amountCents: s.amountCents ?? 0 })) };
      }
    }
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    await this.submit(false);
  }

  /** «Sovrascrivi comunque»: ripete il salvataggio senza expectedVersion, così vince questa versione. */
  protected async overwrite(): Promise<void> {
    await this.submit(true);
  }

  /** «Ricarica»: rilegge il movimento com'è adesso e lo rimette nel form al posto delle modifiche fatte qui. */
  protected async reloadEntry(): Promise<void> {
    const id = this.id();
    if (!id) return;
    this.saving.set(true);
    this.serverError.set('');
    try {
      const e = await unwrap(this.api.client.GET('/api/entries/{id}', { params: { path: { id } } }));
      this.conflict.set(false);
      if (e.deletedAt) {
        this.loadError.set('Il movimento è stato eliminato: ripristinalo prima di modificarlo.');
        return;
      }
      this.original.set(e);
      this.fill(e);
      this.touched.set(false);
    } catch (err) {
      this.serverError.set(err instanceof Error ? err.message : 'Errore.');
    } finally {
      this.saving.set(false);
    }
  }

  private async submit(overwrite: boolean): Promise<void> {
    this.touched.set(true);
    this.serverError.set('');
    const req = this.buildRequest(overwrite);
    if (typeof req === 'string') {
      this.serverError.set(req);
      return;
    }
    this.saving.set(true);
    this.conflict.set(false);
    try {
      const id = this.id();
      const saved = id
        ? await unwrap(this.api.client.PUT('/api/entries/{id}', { params: { path: { id } }, body: req }))
        : await unwrap(this.api.client.POST('/api/entries', { body: req }));
      this.session.changed();
      this.toasts.show(id ? 'Modifiche salvate.' : 'Movimento aggiunto.', 'success');
      await this.router.navigate(['/movimenti', saved.id], { replaceUrl: true });
    } catch (err) {
      // Il form resta com'è: l'utente sceglie se ricaricare o sovrascrivere.
      if (err instanceof ApiError && err.status === 409 && err.code === ENTRY_CONFLICT) this.conflict.set(true);
      else this.serverError.set(err instanceof Error ? err.message : 'Errore.');
    } finally {
      this.saving.set(false);
    }
  }
}
