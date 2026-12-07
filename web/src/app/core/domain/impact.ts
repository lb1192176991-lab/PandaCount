import { formatCents } from './money';

/** I campi di un movimento che servono a calcolarne l'effetto su un saldo. */
export interface ImpactEntry {
  type: 'expense' | 'transfer' | 'income';
  paidById: string;
  totalCents: number;
  deletedAt?: string | null;
  shares: readonly { memberId: string; amountCents: number }[];
}

/**
 * Effetto di un movimento sul saldo di `memberId` (la colonna di destra dell'elenco dei movimenti): quanto
 * gli devono, la sua quota, quanto ha dato o ricevuto. null se il movimento non lo riguarda (o è eliminato).
 */
export function selfImpact(e: ImpactEntry, memberId: string | null, currency: string): { text: string; positive: boolean } | null {
  if (!memberId || e.deletedAt) return null;
  const share = e.shares.find((s) => s.memberId === memberId)?.amountCents ?? 0;
  const sign = e.type === 'income' ? -1 : 1;
  const delta = sign * ((e.paidById === memberId ? e.totalCents : 0) - share);
  if (delta === 0 && share === 0 && e.paidById !== memberId) return null;
  if (delta === 0) return { text: $localize`:@@domain.impact.even:in pari`, positive: false };
  if (e.type === 'transfer') {
    return delta > 0
      ? { text: $localize`:@@domain.impact.gave:hai dato ${formatCents(delta, currency)}:amount:`, positive: true }
      : { text: $localize`:@@domain.impact.received:hai ricevuto ${formatCents(-delta, currency)}:amount:`, positive: false };
  }
  return delta > 0
    ? { text: $localize`:@@domain.impact.owed:ti devono ${formatCents(delta, currency)}:amount:`, positive: true }
    : { text: $localize`:@@domain.impact.share:la tua quota: ${formatCents(-delta, currency)}:amount:`, positive: false };
}
