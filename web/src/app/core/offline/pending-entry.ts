import type { EntryType, Member } from '../http/api';
import { convertTotal, rateFromApi, splitProportional } from '../domain/currency';
import { plural } from '../domain/format';
import { selfImpact } from '../domain/impact';
import { previewSplit } from '../domain/split';
import type { PendingEntry } from './outbox-store';

// Un movimento da inviare come lo calcolerà il server (stesse regole di split.ts e currency.ts): serve a
// mostrarlo nell'elenco con importi, quote ed effetto sul proprio saldo prima che arrivi al server.

export interface ProvisionalEntry {
  id: string;
  type: EntryType;
  description: string;
  date: string;
  paidById: string;
  paidByName: string;
  /** Totale nella valuta del gruppo (convertito, per la valuta estera). */
  totalCents: number;
  originalCurrency: string | null;
  originalTotalCents: number | null;
  /** Quote nella valuta del gruppo; per la valuta estera anche quelle nella valuta originale. */
  shares: { memberId: string; memberName: string; amountCents: number; originalAmountCents: number | null }[];
}

type PendingData = Pick<PendingEntry, 'id' | 'request' | 'names'>;
type Named = Pick<Member, 'id' | 'name'>;

/** Il movimento calcolato con i nomi attuali dei membri (o quelli salvati con il movimento, se non ci sono più). */
export function provisionalEntry(item: PendingData, members: readonly Named[]): ProvisionalEntry {
  const r = item.request;
  const name = (id: string) => members.find((m) => m.id === id)?.name ?? item.names[id] ?? '—';
  const participants = (r.shares ?? []).map((s) => ({ id: s.memberId, name: name(s.memberId), amountCents: s.amountCents ?? 0, weight: s.weight ?? 1 }));
  const rate = r.originalCurrency ? rateFromApi(r.exchangeRate) : null;
  let total = r.totalCents;
  let lines: { memberId: string; amountCents: number; originalAmountCents: number | null }[];
  try {
    lines = previewSplit(r.splitMode, r.totalCents, participants).lines.map((l) => ({ ...l, originalAmountCents: null }));
    if (rate) {
      total = convertTotal(r.totalCents, rate);
      const converted = splitProportional(
        total,
        lines.map((l) => l.amountCents),
      );
      lines = lines.map((l, i) => ({ memberId: l.memberId, amountCents: converted[i], originalAmountCents: l.amountCents }));
    }
  } catch {
    // Dati che il server rifiuterà (es. quote che non tornano): si mostra solo il totale.
    lines = [];
  }
  return {
    id: item.id,
    type: r.type,
    description: r.description,
    date: r.date,
    paidById: r.paidById,
    paidByName: name(r.paidById),
    totalCents: total,
    originalCurrency: rate ? (r.originalCurrency ?? null) : null,
    originalTotalCents: rate ? r.totalCents : null,
    shares: lines.filter((l) => l.amountCents > 0 || (l.originalAmountCents ?? 0) > 0).map((l) => ({ ...l, memberName: name(l.memberId) })),
  };
}

/** Di quanto cambierà il saldo di `memberId` quando i movimenti saranno arrivati al server (stessa convenzione dei saldi). */
export function pendingBalanceDelta(entries: readonly ProvisionalEntry[], memberId: string | null): number {
  if (!memberId) return 0;
  let delta = 0;
  for (const e of entries) {
    const share = e.shares.find((s) => s.memberId === memberId)?.amountCents ?? 0;
    const sign = e.type === 'income' ? -1 : 1;
    delta += sign * ((e.paidById === memberId ? e.totalCents : 0) - share);
  }
  return delta;
}

/** Effetto del movimento sul proprio saldo, come nella colonna di destra dell'elenco. */
export function pendingImpact(e: ProvisionalEntry, memberId: string | null, currency: string): { text: string; positive: boolean } | null {
  return selfImpact(e, memberId, currency);
}

/**
 * Movimenti da inviare nel formato dell'import (JSON di Tricount, con i campi della valuta estera degli export
 * di PandaCount): se il link del gruppo non vale più si scaricano e si possono importare altrove.
 */
export function pendingAsImportRows(items: readonly PendingData[], members: readonly Named[]): Record<string, unknown>[] {
  const decimal = (cents: number) => cents / 100;
  return items.map((item) => {
    const e = provisionalEntry(item, members);
    const row: Record<string, unknown> = {
      date: e.date,
      type: e.type,
      description: e.description,
      ...(item.request.category ? { category: item.request.category } : {}),
      paid_by: e.paidByName,
      total: decimal(e.totalCents),
      shares: Object.fromEntries(e.shares.map((s) => [s.memberName, decimal(s.amountCents)])),
    };
    if (e.originalCurrency && e.originalTotalCents !== null) {
      row['original_currency'] = e.originalCurrency;
      row['original_total'] = decimal(e.originalTotalCents);
      row['exchange_rate'] = item.request.exchangeRate;
      row['original_shares'] = Object.fromEntries(e.shares.map((s) => [s.memberName, decimal(s.originalAmountCents ?? 0)]));
    }
    return row;
  });
}

/** Avviso prima di togliere un gruppo dal dispositivo: i movimenti non inviati esistono solo qui. */
export function pendingLostWarning(n: number): string {
  return plural(
    n,
    $localize`:@@core.offline.pendingLost.one:Attenzione: 1 movimento scritto su questo dispositivo non è ancora stato inviato e verrà perso.`,
    $localize`:@@core.offline.pendingLost.other:Attenzione: ${n}:count: movimenti scritti su questo dispositivo non sono ancora stati inviati e verranno persi.`,
  );
}

/** UUID v4 per un movimento nuovo: chiave locale e Idempotency-Key. */
export function newPendingId(random: Pick<Crypto, 'getRandomValues'> & Partial<Pick<Crypto, 'randomUUID'>> = crypto): string {
  if (typeof random.randomUUID === 'function') return random.randomUUID();
  const b = random.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
