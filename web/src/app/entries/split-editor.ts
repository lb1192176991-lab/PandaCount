import { ChangeDetectionStrategy, Component, type Signal, computed, input, signal } from '@angular/core';
import { centsToInput, formatCents, parseCents } from '../core/domain/money';
import { type SplitMember, type SplitMode, previewSplit, serverOrder } from '../core/domain/split';
import { inputChecked, inputValue } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { type ParticipantsState, splitPreviewOf } from './entry-request';

const MAX_WEIGHT = 1_000_000;

/**
 * Stato della divisione del form del movimento: modalità, chi è incluso, quote scritte e numero di quote.
 * Lo crea il form (che lo usa per la richiesta e il riepilogo) e lo passa a <app-split-editor>, che lo mostra.
 */
export class SplitDraft {
  readonly mode = signal<SplitMode>('equal');
  readonly state = signal<ParticipantsState>({});
  /**
   * L'utente ha scritto a mano almeno una quota in modalità «Importi» (o il movimento salvato era già a importi
   * esatti): da quel momento le quote non si ricalcolano più da sole.
   */
  readonly manualShares = signal(false);

  readonly orderedMembers = computed(() => serverOrder(this.members()));
  readonly includedCount = computed(() => this.members().filter((m) => this.state()[m.id]?.on).length);
  readonly preview = computed(() => splitPreviewOf(this.mode(), this.totalCents(), this.members(), this.state()));

  /** `members`: i membri del form; `totalCents`: il totale scritto (null se non valido). */
  constructor(
    readonly members: Signal<readonly SplitMember[]>,
    private readonly totalCents: Signal<number | null>,
  ) {}

  setMode(mode: SplitMode): void {
    this.mode.set(mode);
    this.prefillExact();
  }

  /**
   * Modalità «Importi»: finché nessuna quota è stata scritta a mano i campi mostrano la divisione in parti
   * uguali del totale tra i selezionati, con lo stesso calcolo e lo stesso resto di «In parti uguali»
   * (previewSplit: ordine del server). Si richiama entrando nella modalità e quando cambiano il totale o i
   * selezionati; dopo la prima modifica a mano non tocca più nulla.
   */
  prefillExact(): void {
    if (this.mode() !== 'exact' || this.manualShares()) return;
    const total = this.totalCents();
    const st = this.state();
    const included = this.members().filter((m) => st[m.id]?.on);
    const lines = total && included.length ? previewSplit('equal', total, included).lines : [];
    const amounts = new Map(lines.map((l) => [l.memberId, centsToInput(l.amountCents)]));
    this.state.set(Object.fromEntries(Object.entries(st).map(([id, p]) => [id, { ...p, amount: amounts.get(id) ?? '' }])));
  }

  /** «Dividi in parti uguali»: butta le quote scritte a mano e torna alla precompilazione automatica. */
  resetExact(): void {
    this.manualShares.set(false);
    this.prefillExact();
  }

  toggle(memberId: string, on: boolean): void {
    this.state.update((s) => ({ ...s, [memberId]: { ...(s[memberId] ?? { amount: '', weight: 1 }), on } }));
    this.prefillExact();
  }

  setAll(on: boolean): void {
    this.state.update((s) => Object.fromEntries(this.members().map((m) => [m.id, { ...(s[m.id] ?? { amount: '', weight: 1 }), on }])));
    this.prefillExact();
  }

  setAmount(memberId: string, amount: string): void {
    this.manualShares.set(true);
    this.state.update((s) => ({ ...s, [memberId]: { ...s[memberId], amount } }));
  }

  setWeight(memberId: string, weight: number): void {
    const w = Math.min(MAX_WEIGHT, Math.max(1, Number.isInteger(weight) ? weight : 1));
    this.state.update((s) => ({ ...s, [memberId]: { ...s[memberId], weight: w } }));
  }
}

/** Il riquadro «Diviso tra» del form del movimento: modalità di divisione e partecipanti con le loro quote. */
@Component({
  selector: 'app-split-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Avatar],
  host: { class: 'contents' },
  template: `
    <fieldset class="split">
      <legend class="split__legend">{{ legend() }}</legend>
      <div class="segmented segmented--full" role="radiogroup" aria-label="Modalità di divisione" i18n-aria-label="@@entries.split.mode.ariaLabel">
        @for (m of modes; track m.value) {
          <button type="button" role="radio" class="segmented__item" [attr.aria-checked]="split().mode() === m.value" (click)="split().setMode(m.value)">
            {{ m.label }}
          </button>
        }
      </div>
      <div class="split__tools">
        <span class="muted small" i18n="@@entries.split.selected">{{ split().includedCount() }} di {{ split().members().length }} selezionati</span>
        <button type="button" class="btn btn--small btn--ghost" (click)="split().setAll(split().includedCount() !== split().members().length)">
          {{ toggleAllLabel() }}
        </button>
      </div>
      <ul class="participants">
        @for (m of split().orderedMembers(); track m.id) {
          @let p = split().state()[m.id];
          <li class="participant" [class.is-off]="!p?.on">
            <label class="participant__who">
              <input type="checkbox" [checked]="p?.on" (change)="split().toggle(m.id, checked($event))" />
              <app-avatar [name]="m.name" [id]="m.id" size="sm" />
              <span class="participant__name">{{ m.name }}</span>
            </label>
            @if (p?.on) {
              @switch (split().mode()) {
                @case ('exact') {
                  <input
                    class="input input--small input--amount"
                    inputmode="decimal"
                    autocomplete="off"
                    placeholder="0,00"
                    [attr.aria-label]="shareLabel(m.name)"
                    [value]="p.amount"
                    (input)="split().setAmount(m.id, value($event))"
                    [attr.aria-invalid]="p.amount !== '' && parse(p.amount) === null"
                  />
                }
                @case ('weights') {
                  <span class="stepper" role="group" [attr.aria-label]="weightsLabel(m.name)">
                    <button type="button" class="stepper__btn" aria-label="Una quota in meno" i18n-aria-label="@@entries.split.weights.decrease.ariaLabel" [disabled]="p.weight <= 1" (click)="split().setWeight(m.id, p.weight - 1)">−</button>
                    <input
                      class="stepper__value"
                      inputmode="numeric"
                      [attr.aria-label]="weightInputLabel(m.name)"
                      [value]="p.weight"
                      (change)="weightInput(m.id, $event)"
                    />
                    <button type="button" class="stepper__btn" aria-label="Una quota in più" i18n-aria-label="@@entries.split.weights.increase.ariaLabel" (click)="split().setWeight(m.id, p.weight + 1)">+</button>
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
      @if (split().mode() === 'exact' && split().manualShares()) {
        <button type="button" class="btn btn--small btn--ghost" (click)="split().resetExact()" i18n="@@entries.split.resetExact">Dividi in parti uguali</button>
      }
    </fieldset>
  `,
})
export class SplitEditor {
  readonly split = input.required<SplitDraft>();
  /** Titolo del riquadro (dipende dal tipo di movimento: «Diviso tra», «Spetta a», «A»). */
  readonly legend = input.required<string>();
  /** Valuta in cui si scrivono totale e quote. */
  readonly currency = input.required<string>();

  protected readonly value = inputValue;
  protected readonly checked = inputChecked;
  protected readonly parse = parseCents;
  protected readonly modes: { value: SplitMode; label: string }[] = [
    { value: 'equal', label: $localize`:@@entries.split.mode.equal:In parti uguali` },
    { value: 'exact', label: $localize`:@@entries.split.mode.exact:Importi` },
    { value: 'weights', label: $localize`:@@entries.split.mode.weights:Quote` },
  ];

  // Etichette con il nome: i18n-aria-label con interpolazione non viene applicato (Angular 22), quindi $localize.
  protected shareLabel(name: string): string {
    return $localize`:@@entries.split.share.ariaLabel:Quota di ${name}:name:`;
  }

  protected weightsLabel(name: string): string {
    return $localize`:@@entries.split.weights.ariaLabel:Quote di ${name}:name:`;
  }

  protected weightInputLabel(name: string): string {
    return $localize`:@@entries.split.weights.input.ariaLabel:Numero di quote di ${name}:name:`;
  }

  protected toggleAllLabel(): string {
    const all = this.split().includedCount() === this.split().members().length;
    return all ? $localize`:@@entries.split.selectNone:Nessuno` : $localize`:@@entries.split.selectAll:Tutti`;
  }

  protected amountFor(memberId: string): string {
    const line = this.split().preview().lines.find((l) => l.memberId === memberId);
    return line ? formatCents(line.amountCents, this.currency()) : '';
  }

  /**
   * Quote scritte a mano: si normalizzano (minimo 1) e il campo mostra il valore usato davvero. Serve
   * riscriverlo: se il valore normalizzato è uguale al precedente (es. 1 → "0" → 1) il binding [value] non
   * cambia e il campo resterebbe "0".
   */
  protected weightInput(memberId: string, e: Event): void {
    const input = e.target as HTMLInputElement;
    const v = input.value.trim();
    this.split().setWeight(memberId, /^\d+$/.test(v) ? Number(v) : 1);
    input.value = String(this.split().state()[memberId]?.weight ?? 1);
  }
}
