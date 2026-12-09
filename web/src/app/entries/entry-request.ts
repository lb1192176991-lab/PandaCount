// Logica del form del movimento senza Angular: corpo della richiesta con la sua validazione, riepilogo della
// divisione sotto il form e stato del form ricavato da un movimento salvato. Il componente tiene solo i signal.

import type { Entry, EntryType, Schemas } from '../core/http/api';
import { convertTotal, hasOriginal, normalizeCurrency, parseRate, rateFromApi, rateToInput } from '../core/domain/currency';
import { plural } from '../core/domain/format';
import { MAX_AMOUNT_CENTS, centsToInput, formatCents, parseAmount, parseCents } from '../core/domain/money';
import { type SplitMember, type SplitMode, type SplitPreview, previewSplit } from '../core/domain/split';

export type EntryRequest = Schemas['EntryRequest'];

/** Stato di un membro nella divisione: incluso, quota scritta (modalità «Importi») e numero di quote. */
export interface ParticipantState {
  on: boolean;
  amount: string;
  weight: number;
}

export type ParticipantsState = Record<string, ParticipantState>;

/** Valori del form come li ha scritti l'utente. */
export interface EntryDraft {
  type: EntryType;
  description: string;
  amountText: string;
  date: string;
  category: string;
  paidById: string;
  /** Rimborso a una sola persona: chi riceve ('' se non ancora scelto). null quando si usano le quote. */
  transferTo: string | null;
  mode: SplitMode;
  /** Membri del form: gli attivi più gli archiviati già presenti nel movimento che si modifica. */
  members: readonly SplitMember[];
  state: ParticipantsState;
  currencyText: string;
  rateText: string;
  groupCurrency: string;
}

/** Codice della valuta estera scritta, o null se è quella del gruppo (o il codice non è valido). */
export function foreignCurrencyOf(currencyText: string, groupCurrency: string): string | null {
  const code = normalizeCurrency(currencyText);
  return code && code !== groupCurrency.toUpperCase() ? code : null;
}

export function currencyErrorOf(currencyText: string): string {
  return currencyText.trim() !== '' && !normalizeCurrency(currencyText) ? $localize`:@@entries.request.currencyCode:La valuta è un codice di tre lettere, es. USD.` : '';
}

/** Anteprima della divisione tra i membri inclusi, come la calcolerà il server. */
export function splitPreviewOf(mode: SplitMode, totalCents: number | null, members: readonly SplitMember[], state: ParticipantsState): SplitPreview {
  const participants = members
    .filter((m) => state[m.id]?.on)
    .map((m) => ({ id: m.id, name: m.name, amountCents: parseCents(state[m.id].amount) ?? 0, weight: state[m.id].weight }));
  return previewSplit(mode, totalCents ?? 0, participants);
}

/** Rimborso semplice: tutto il totale va a una sola persona, come quota esatta. */
export function transferRequest(base: Omit<EntryRequest, 'type' | 'splitMode' | 'shares'>, toMemberId: string): EntryRequest {
  return { ...base, type: 'transfer', splitMode: 'exact', shares: [{ memberId: toMemberId, amountCents: base.totalCents }] };
}

/**
 * Corpo della richiesta, o il primo errore da mostrare. `keptCategory` è la categoria del rimborso semplice
 * (il form non la mostra: resta quella salvata); `expectedVersion`, in modifica, fa rifiutare al server il
 * salvataggio con 409 se il movimento è cambiato da quando è stato aperto.
 */
export function buildEntryRequest(d: EntryDraft, opts: { keptCategory?: string | null; expectedVersion?: number | null } = {}): EntryRequest | string {
  const total = parseCents(d.amountText);
  if (!d.description.trim()) return $localize`:@@entries.request.noDescription:Scrivi una descrizione.`;
  if (total === null) return parseAmount(d.amountText).error || $localize`:@@entries.request.invalidAmount:Importo non valido.`;
  if (total === 0) return $localize`:@@entries.request.zeroAmount:L'importo deve essere maggiore di zero.`;
  if (!d.paidById) return $localize`:@@entries.request.noPayer:Scegli chi ha pagato.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return $localize`:@@entries.request.noDate:Scegli una data.`;
  const currencyError = currencyErrorOf(d.currencyText);
  if (currencyError) return currencyError;
  const foreign = foreignCurrencyOf(d.currencyText, d.groupCurrency);
  const rate = foreign ? parseRate(d.rateText).rate : null;
  if (foreign && !rate) return parseRate(d.rateText).error || $localize`:@@entries.request.invalidRate:Cambio non valido.`;
  if (foreign && rate && convertTotal(total, rate) > MAX_AMOUNT_CENTS) {
    return $localize`:@@entries.request.convertedTooBig:Importo convertito troppo grande: il massimo è ${formatCents(MAX_AMOUNT_CENTS, d.groupCurrency)}:max:.`;
  }
  const simpleTransfer = d.transferTo !== null;
  const base = {
    date: d.date,
    type: d.type,
    description: d.description.trim(),
    paidById: d.paidById,
    totalCents: total,
    category: simpleTransfer ? (opts.keptCategory ?? null) : d.category.trim() || null,
    // Con la valuta estera totale e quote esatte sono nella valuta originale: li converte il server.
    // Il cambio viaggia come numero JSON: ha al massimo 15 cifre significative, quindi arriva identico.
    ...(foreign && rate ? { originalCurrency: foreign, exchangeRate: Number(rate.text) } : {}),
    ...(opts.expectedVersion ? { expectedVersion: opts.expectedVersion } : {}),
  };
  if (d.transferTo !== null) {
    if (!d.transferTo) return $localize`:@@entries.request.noRecipient:Scegli a chi vanno i soldi.`;
    return transferRequest(base, d.transferTo);
  }
  const st = d.state;
  const included = d.members.filter((m) => st[m.id]?.on);
  if (!included.length) return $localize`:@@entries.request.noParticipants:Scegli almeno una persona.`;
  switch (d.mode) {
    case 'equal':
      return { ...base, splitMode: 'equal', shares: included.map((m) => ({ memberId: m.id })) };
    case 'weights':
      return { ...base, splitMode: 'weights', shares: included.map((m) => ({ memberId: m.id, weight: st[m.id].weight })) };
    case 'exact': {
      const shares = included.map((m) => ({ memberId: m.id, amountCents: parseCents(st[m.id].amount || '0') }));
      if (shares.some((s) => s.amountCents === null)) return $localize`:@@entries.request.invalidShare:Una delle quote non è un importo valido.`;
      if (splitPreviewOf('exact', total, d.members, st).unassignedCents !== 0) return $localize`:@@entries.request.sharesMismatch:La somma delle quote deve essere uguale al totale.`;
      return { ...base, splitMode: 'exact', shares: shares.map((s) => ({ memberId: s.memberId, amountCents: s.amountCents ?? 0 })) };
    }
  }
}

export interface Remainder {
  main: string;
  sub: string;
  tone: 'ok' | 'warn' | 'error' | 'neutral';
}

/** Riepilogo sotto il form: quanto resta da assegnare, quanto a testa, a chi va il resto. `currency`: valuta in cui si scrive. */
export function entryRemainder(d: EntryDraft, currency: string): Remainder {
  const total = parseCents(d.amountText);
  const cur = currency;
  if (total === null) return { main: $localize`:@@entries.request.remainder.enterAmount:Inserisci l'importo`, sub: '', tone: 'neutral' };
  if (d.transferTo !== null) {
    const to = d.members.find((m) => m.id === d.transferTo);
    const from = d.members.find((m) => m.id === d.paidById);
    return to && from
      ? { main: $localize`:@@entries.request.remainder.transfer:${from.name}:from: dà ${formatCents(total, cur)}:amount: a ${to.name}:to:`, sub: '', tone: 'ok' }
      : { main: $localize`:@@entries.request.remainder.noRecipient:Scegli a chi vanno i soldi`, sub: '', tone: 'warn' };
  }
  const p = splitPreviewOf(d.mode, total, d.members, d.state);
  const n = p.lines.length;
  if (n === 0) return { main: $localize`:@@entries.request.remainder.noParticipants:Scegli almeno una persona`, sub: '', tone: 'warn' };
  const people = plural(n, $localize`:@@entries.request.people.one:${n}:count: persona`, $localize`:@@entries.request.people.other:${n}:count: persone`);
  if (d.mode === 'exact') {
    const left = p.unassignedCents;
    if (left === 0) {
      return {
        main: $localize`:@@entries.request.remainder.allAssigned:Tutto assegnato`,
        sub: $localize`:@@entries.request.remainder.totalAmong:${formatCents(total, cur)}:amount: tra ${people}:people:`,
        tone: 'ok',
      };
    }
    return left > 0
      ? {
          main: $localize`:@@entries.request.remainder.toAssign:Da assegnare: ${formatCents(left, cur)}:amount:`,
          sub: $localize`:@@entries.request.remainder.assignedOf:Assegnati ${formatCents(total - left, cur)}:assigned: su ${formatCents(total, cur)}:total:`,
          tone: 'error',
        }
      : {
          main: $localize`:@@entries.request.remainder.overAssigned:Assegnati ${formatCents(-left, cur)}:amount: in più`,
          sub: $localize`:@@entries.request.remainder.totalIs:Il totale è ${formatCents(total, cur)}:total:`,
          tone: 'error',
        };
  }
  const names = p.roundingMemberIds.map((id) => d.members.find((m) => m.id === id)?.name ?? '');
  const rest = p.roundingCents
    ? $localize`:@@entries.request.remainder.rounding:Resto di ${p.roundingCents}:cents: cent: +1 cent a ${names.join(', ')}:names:`
    : $localize`:@@entries.request.remainder.noRounding:Nessun resto da assegnare`;
  if (d.mode === 'equal') {
    const base = Math.trunc(total / n);
    return { main: $localize`:@@entries.request.remainder.perHead:${formatCents(base, cur)}:amount: a testa · ${people}:people:`, sub: rest, tone: 'ok' };
  }
  const weights = d.members.filter((m) => d.state[m.id]?.on).reduce((acc, m) => acc + d.state[m.id].weight, 0);
  const shares = plural(weights, $localize`:@@entries.request.weights.one:${weights}:count: quota`, $localize`:@@entries.request.weights.other:${weights}:count: quote`);
  return { main: $localize`:@@entries.request.remainder.weightsAmong:${shares}:weights: tra ${people}:people:`, sub: rest, tone: 'ok' };
}

/** Stato del form ricavato da un movimento salvato (modifica). */
export interface FilledEntry {
  type: EntryType;
  description: string;
  amountText: string;
  date: string;
  category: string;
  paidById: string;
  transferTo: string;
  /** Trasferimento con più destinatari (es. importato): si modifica con l'elenco delle quote. */
  multiTransfer: boolean;
  mode: SplitMode;
  state: ParticipantsState;
  /** Le quote valgono come scritte a mano: in modalità «Importi» non si ricalcolano da sole. */
  manualShares: boolean;
  currencyText: string;
  rateText: string;
}

/**
 * Riempie il form con un movimento da inviare (scritto offline e non ancora arrivato al server): la richiesta
 * com'era stata scritta, con la sua modalità di divisione. Un pagante o un destinatario che non è più tra i
 * membri resta da scegliere di nuovo; i partecipanti che non ci sono più spariscono dalla divisione.
 */
export function fillFromRequest(r: EntryRequest, members: readonly SplitMember[], groupCurrency: string): FilledEntry {
  const known = new Set(members.map((m) => m.id));
  const shares = new Map(r.shares.map((s) => [s.memberId, s]));
  const state: ParticipantsState = {};
  for (const m of members) {
    const s = shares.get(m.id);
    state[m.id] = { on: !!s, amount: typeof s?.amountCents === 'number' ? centsToInput(s.amountCents) : '', weight: s?.weight ?? 1 };
  }
  const rate = r.originalCurrency ? rateFromApi(r.exchangeRate) : null;
  const simpleTransfer = r.type === 'transfer' && r.shares.length === 1;
  return {
    type: r.type,
    description: r.description,
    amountText: centsToInput(r.totalCents),
    date: r.date,
    category: r.category ?? '',
    paidById: known.has(r.paidById) ? r.paidById : '',
    transferTo: simpleTransfer && known.has(r.shares[0].memberId) ? r.shares[0].memberId : '',
    multiTransfer: r.type === 'transfer' && !simpleTransfer,
    mode: simpleTransfer ? 'exact' : r.splitMode,
    state,
    manualShares: r.splitMode === 'exact',
    currencyText: rate && r.originalCurrency ? r.originalCurrency : groupCurrency,
    rateText: rate ? rateToInput(rate) : '',
  };
}

/**
 * Riempie il form con un movimento salvato. Con la valuta estera tornano totale e quote ORIGINALI, con valuta
 * e cambio salvati, così salvare senza cambiare nulla fa ricalcolare al server gli stessi identici importi. Se
 * le quote sono esattamente quelle di una divisione in parti uguali si riapre in quella modalità.
 */
export function fillFromEntry(e: Entry, members: readonly SplitMember[], groupCurrency: string): FilledEntry {
  const savedRate = hasOriginal(e) ? rateFromApi(e.exchangeRate) : null;
  const foreign = hasOriginal(e) && savedRate ? e : null;
  const total = foreign ? foreign.originalTotalCents : e.totalCents;
  const shares = new Map(e.shares.map((s) => [s.memberId, foreign ? (s.originalAmountCents ?? s.amountCents) : s.amountCents]));
  const state: ParticipantsState = {};
  for (const m of members) {
    const amount = shares.get(m.id);
    state[m.id] = { on: amount !== undefined, amount: amount !== undefined ? centsToInput(amount) : '', weight: 1 };
  }
  const participants = members.filter((m) => shares.has(m.id));
  const equal = previewSplit('equal', total, participants);
  const isEqual = equal.lines.every((l) => shares.get(l.memberId) === l.amountCents);
  const mode: SplitMode = isEqual && participants.length > 0 && e.type !== 'transfer' ? 'equal' : 'exact';
  return {
    type: e.type,
    description: e.description,
    amountText: centsToInput(total),
    date: e.date,
    category: e.category ?? '',
    paidById: e.paidById,
    transferTo: e.type === 'transfer' && e.shares.length === 1 ? e.shares[0].memberId : '',
    multiTransfer: e.type === 'transfer' && e.shares.length !== 1,
    mode,
    state,
    // Un movimento salvato con importi esatti resta com'è: le sue quote valgono come scritte a mano.
    manualShares: mode === 'exact',
    currencyText: foreign ? foreign.originalCurrency : groupCurrency,
    rateText: savedRate && foreign ? rateToInput(savedRate) : '',
  };
}
