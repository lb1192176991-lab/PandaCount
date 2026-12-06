// Replica esatta di PandaCount.Shared/SplitCalculator.cs e dell'ordinamento usato dal server
// (EntryService.ValidateAndComputeShares): il form mostra gli stessi centesimi che salverà l'API.

export type SplitMode = 'equal' | 'exact' | 'weights';

/**
 * Parti uguali: i centesimi di resto vanno, uno a testa, ai primi partecipanti nell'ordine ricevuto.
 * Identico a SplitCalculator.Equal.
 */
export function splitEqual(totalCents: number, participants: number): number[] {
  if (!Number.isInteger(participants) || participants <= 0) throw new RangeError('participants');
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new RangeError('totalCents');
  const base = Math.trunc(totalCents / participants);
  const remainder = totalCents % participants;
  return Array.from({ length: participants }, (_, i) => base + (i < remainder ? 1 : 0));
}

/**
 * Divisione per pesi con il metodo dei resti più grandi (a parità di resto vince il primo nell'ordine).
 * Identico a SplitCalculator.Weighted: i prodotti totale×peso superano 2^53, quindi BigInt (lì Int128).
 */
export function splitWeighted(totalCents: number, weights: readonly number[]): number[] {
  if (weights.length === 0) throw new RangeError('weights');
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new RangeError('totalCents');
  if (weights.some((w) => !Number.isInteger(w) || w <= 0)) throw new RangeError('weights');

  const total = BigInt(totalCents);
  const sum = weights.reduce((acc, w) => acc + BigInt(w), 0n);
  const result: bigint[] = [];
  const remainders: bigint[] = [];
  let assigned = 0n;
  for (const w of weights) {
    const numerator = total * BigInt(w);
    const share = numerator / sum; // divisione intera, tronca come in C#
    result.push(share);
    remainders.push(numerator % sum);
    assigned += share;
  }

  const left = Number(total - assigned);
  const order = weights
    .map((_, i) => i)
    .sort((a, b) => (remainders[a] === remainders[b] ? a - b : remainders[a] > remainders[b] ? -1 : 1))
    .slice(0, left);
  for (const i of order) result[i] += 1n;
  return result.map((v) => Number(v));
}

/**
 * Confronto come StringComparer.OrdinalIgnoreCase di .NET: unità UTF-16 confrontate dopo la
 * conversione in maiuscolo carattere per carattere (mappatura semplice: "ß" resta "ß").
 */
export function compareOrdinalIgnoreCase(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = upper(a[i]);
    const cb = upper(b[i]);
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

function upper(ch: string): number {
  const u = ch.toUpperCase();
  return (u.length === 1 ? u : ch).charCodeAt(0);
}

/**
 * Confronto come Guid.CompareTo di .NET: i campi sono confrontati senza segno nell'ordine in cui
 * compaiono nella forma testuale, quindi basta il confronto delle stringhe esadecimali minuscole.
 */
export function compareGuid(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface SplitMember {
  id: string;
  name: string;
}

/** Ordine del server per distribuire i resti: nome (OrdinalIgnoreCase), poi id. */
export function serverOrder<T extends SplitMember>(members: readonly T[]): T[] {
  return [...members].sort((a, b) => compareOrdinalIgnoreCase(a.name, b.name) || compareGuid(a.id, b.id));
}

export interface SplitLine {
  memberId: string;
  amountCents: number;
}

export interface SplitPreview {
  /** Quote calcolate, nell'ordine del server (anche quelle a zero). */
  lines: SplitLine[];
  /** Totale meno somma delle quote: 0 se la divisione torna (con exact può essere ≠ 0). */
  unassignedCents: number;
  /** Centesimi di resto distribuiti uno a testa (equal/weights), per spiegarlo nel form. */
  roundingCents: number;
  /** Chi ha ricevuto un centesimo di resto. */
  roundingMemberIds: string[];
}

export interface SplitParticipant extends SplitMember {
  amountCents?: number | null;
  weight?: number | null;
}

/** Anteprima della divisione come la calcolerà il server. */
export function previewSplit(mode: SplitMode, totalCents: number, participants: readonly SplitParticipant[]): SplitPreview {
  const ordered = serverOrder(participants);
  if (ordered.length === 0) return { lines: [], unassignedCents: totalCents, roundingCents: 0, roundingMemberIds: [] };

  if (mode === 'exact') {
    const lines = ordered.map((p) => ({ memberId: p.id, amountCents: p.amountCents ?? 0 }));
    const sum = lines.reduce((acc, l) => acc + l.amountCents, 0);
    return { lines, unassignedCents: totalCents - sum, roundingCents: 0, roundingMemberIds: [] };
  }

  let amounts: number[];
  let floors: number[];
  if (mode === 'equal') {
    amounts = splitEqual(totalCents, ordered.length);
    const base = Math.trunc(totalCents / ordered.length);
    floors = ordered.map(() => base);
  } else {
    const weights = ordered.map((p) => (p.weight && p.weight > 0 ? p.weight : 1));
    amounts = splitWeighted(totalCents, weights);
    const sum = weights.reduce((acc, w) => acc + BigInt(w), 0n);
    floors = weights.map((w) => Number((BigInt(totalCents) * BigInt(w)) / sum));
  }
  const lines = ordered.map((p, i) => ({ memberId: p.id, amountCents: amounts[i] }));
  const roundingMemberIds = ordered.filter((_, i) => amounts[i] > floors[i]).map((p) => p.id);
  return { lines, unassignedCents: 0, roundingCents: roundingMemberIds.length, roundingMemberIds };
}
