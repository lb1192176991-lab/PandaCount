import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiError, type Entry, type EntryType, GroupApi, type Member, unwrap } from '../core/http/api';
import { convertTotal } from '../core/domain/currency';
import { entryTypeLabel, today } from '../core/domain/format';
import { formatCents, parseAmount, parseCents } from '../core/domain/money';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { serverOrder } from '../core/domain/split';
import { offlineHintText, Toasts, inputValue, messageOf } from '../core/ui/ui';
import { Icon } from '../shared/icon';
import { CurrencyDraft, CurrencyFields } from './currency-fields';
import { EntryConflict } from './entry-conflict';
import { type EntryDraft, buildEntryRequest, entryRemainder, fillFromEntry } from './entry-request';
import { SplitDraft, SplitEditor } from './split-editor';

/** `code` del 409 quando il movimento è cambiato dopo l'apertura del form (ProblemCodes sul server). */
export const ENTRY_CONFLICT = 'entry_conflict';

@Component({
  selector: 'app-entry-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, CurrencyFields, SplitEditor, EntryConflict],
  templateUrl: './entry-form.html',
})
export class EntryFormPage {
  /** Id del movimento da modificare (rotta movimenti/:id/modifica). */
  readonly id = input<string>();
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);
  protected readonly value = inputValue;

  protected readonly types: { value: EntryType; label: string; icon: 'receipt' | 'transfer' | 'income' }[] = [
    { value: 'expense', label: entryTypeLabel('expense'), icon: 'receipt' },
    { value: 'transfer', label: entryTypeLabel('transfer'), icon: 'transfer' },
    { value: 'income', label: entryTypeLabel('income'), icon: 'income' },
  ];
  /** Dopo il nome del membro che usa il dispositivo, nelle scelte di chi paga e chi riceve. */
  protected readonly youSuffix = $localize`:Dopo il nome di chi usa il dispositivo, con lo spazio iniziale@@entries.form.youSuffix: (tu)`;
  /** Descrizione proposta per un rimborso (e tolta se si cambia tipo senza averla modificata). */
  private readonly transferDescription = $localize`:@@entries.form.transferDescription:Rimborso`;

  protected readonly type = signal<EntryType>('expense');
  protected readonly description = signal('');
  protected readonly amountText = signal('');
  protected readonly date = signal(today());
  protected readonly category = signal('');
  protected readonly paidById = signal('');
  protected readonly transferTo = signal('');
  /** Trasferimento con più destinatari (es. importato): si usa l'elenco delle quote. */
  private readonly multiTransfer = signal(false);
  private readonly original = signal<Entry | null>(null);
  protected readonly categories = signal<string[]>([]);

  /** Il salvataggio è stato rifiutato perché il movimento è cambiato nel frattempo (409 entry_conflict). */
  protected readonly conflict = signal(false);

  protected readonly ready = signal(false);
  protected readonly loadError = signal('');
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = offlineHintText();
  protected readonly serverError = signal('');
  protected readonly saving = signal(false);
  protected readonly touched = signal(false);

  protected readonly totalCents = computed(() => parseCents(this.amountText()));
  protected readonly amountError = computed(() => parseAmount(this.amountText()).error ?? '');
  protected readonly simpleTransfer = computed(() => this.type() === 'transfer' && !this.multiTransfer());

  /** Valuta (quella del gruppo o una estera) e cambio. */
  protected readonly currency = new CurrencyDraft(this.session.currency);
  /** Totale nella valuta del gruppo come lo calcolerà il server; null se non c'è valuta estera o manca un dato. */
  protected readonly convertedCents = computed(() => {
    const total = this.totalCents();
    const rate = this.currency.rate();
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
  /** Modalità di divisione, partecipanti e loro quote. */
  protected readonly split = new SplitDraft(this.members, this.totalCents);

  /** Il form come l'ha scritto l'utente: da qui la richiesta e il riepilogo. */
  private readonly draft = computed<EntryDraft>(() => ({
    type: this.type(),
    description: this.description(),
    amountText: this.amountText(),
    date: this.date(),
    category: this.category(),
    paidById: this.paidById(),
    transferTo: this.simpleTransfer() ? this.transferTo() : null,
    mode: this.split.mode(),
    members: this.members(),
    state: this.split.state(),
    currencyText: this.currency.text(),
    rateText: this.currency.rateText(),
    groupCurrency: this.session.currency(),
  }));
  protected readonly remainder = computed(() => entryRemainder(this.draft(), this.currency.display()));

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
        .then((c) => this.currency.setUsed(c))
        .catch(() => undefined);
      this.currency.text.set(this.session.currency());
      if (id) {
        const e = await unwrap(this.api.client.GET('/api/entries/{id}', { params: { path: { id } } }));
        if (e.deletedAt) throw new Error(deletedMessage());
        this.original.set(e);
        this.fill(e);
      } else {
        const self = this.session.self();
        const active = this.session.activeMembers();
        this.paidById.set(self && !self.isArchived ? self.id : (serverOrder(active)[0]?.id ?? ''));
        this.split.state.set(Object.fromEntries(active.map((m) => [m.id, { on: true, amount: '', weight: 1 }])));
      }
      this.ready.set(true);
    } catch (e) {
      this.loadError.set(messageOf(e));
    }
  }

  private fill(e: Entry): void {
    const f = fillFromEntry(e, this.members(), this.session.currency());
    this.currency.reset(f.currencyText, f.rateText);
    this.type.set(f.type);
    this.description.set(f.description);
    this.amountText.set(f.amountText);
    this.date.set(f.date);
    this.category.set(f.category);
    this.paidById.set(f.paidById);
    this.multiTransfer.set(f.multiTransfer);
    this.transferTo.set(f.transferTo);
    this.split.state.set(f.state);
    this.split.mode.set(f.mode);
    this.split.manualShares.set(f.manualShares);
  }

  protected setAmountText(text: string): void {
    this.amountText.set(text);
    this.split.prefillExact();
  }

  protected payerLabel(): string {
    return this.type() === 'transfer'
      ? $localize`:@@entries.form.payer.transfer:Da`
      : this.type() === 'income'
        ? $localize`:@@entries.form.payer.income:Ricevuta da`
        : $localize`:@@entries.form.payer.expense:Pagato da`;
  }

  protected sharesLabel(): string {
    return this.type() === 'income'
      ? $localize`:@@entries.form.shares.income:Spetta a`
      : this.type() === 'transfer'
        ? $localize`:@@entries.form.to:A`
        : $localize`:@@entries.form.shares.expense:Diviso tra`;
  }

  protected pageTitle(): string {
    return this.id() ? $localize`:@@entries.form.title.edit:Modifica movimento` : $localize`:@@entries.form.title.new:Nuovo movimento`;
  }

  protected descriptionPlaceholder(): string {
    return this.type() === 'transfer'
      ? $localize`:@@entries.form.description.placeholder.transfer:Rimborso`
      : this.type() === 'income'
        ? $localize`:@@entries.form.description.placeholder.income:Es. caparra restituita`
        : $localize`:@@entries.form.description.placeholder.expense:Es. cena, spesa, benzina`;
  }

  protected submitLabel(): string {
    if (this.saving()) return $localize`:@@entries.form.submit.saving:Salvataggio…`;
    return this.id() ? $localize`:@@entries.form.submit.edit:Salva modifiche` : $localize`:@@entries.form.submit.add:Aggiungi`;
  }

  protected setType(t: EntryType): void {
    this.type.set(t);
    if (t === 'transfer' && !this.description().trim()) this.description.set(this.transferDescription);
    if (t !== 'transfer' && this.description() === this.transferDescription) this.description.set('');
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
        this.loadError.set(deletedMessage());
        return;
      }
      this.original.set(e);
      this.fill(e);
      this.touched.set(false);
    } catch (err) {
      this.serverError.set(messageOf(err));
    } finally {
      this.saving.set(false);
    }
  }

  private async submit(overwrite: boolean): Promise<void> {
    this.touched.set(true);
    this.serverError.set('');
    const req = buildEntryRequest(this.draft(), {
      keptCategory: this.original()?.category ?? null,
      // In modifica: il server rifiuta con 409 se il movimento è cambiato da quando è stato aperto.
      expectedVersion: this.id() && !overwrite ? (this.original()?.version ?? null) : null,
    });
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
      this.toasts.show(id ? $localize`:@@entries.form.saved:Modifiche salvate.` : $localize`:@@entries.form.added:Movimento aggiunto.`, 'success');
      await this.router.navigate(['/movimenti', saved.id], { replaceUrl: true });
    } catch (err) {
      // Il form resta com'è: l'utente sceglie se ricaricare o sovrascrivere.
      if (err instanceof ApiError && err.status === 409 && err.code === ENTRY_CONFLICT) this.conflict.set(true);
      else this.serverError.set(messageOf(err));
    } finally {
      this.saving.set(false);
    }
  }
}

function deletedMessage(): string {
  return $localize`:@@entries.form.deleted:Il movimento è stato eliminato: ripristinalo prima di modificarlo.`;
}
