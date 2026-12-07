// Valuta estera: replica esatta di SplitCalculator.ConvertTotal e SplitCalculator.Proportional
// (PandaCount.Shared), così il form mostra gli stessi centesimi che salverà il server.
// Il cambio è un decimale con al massimo 8 cifre dopo la virgola: qui è un intero scalato di 10^8 (BigInt),
// mai un numero in virgola mobile. I vettori di docs/currency-vectors.json verificano la parità.

import { formatCents } from './money';

/** Cifre decimali del cambio (come numeric(18,8) sul server). */
export const RATE_DECIMALS = 8;
const RATE_SCALE = 10n ** BigInt(RATE_DECIMALS);
/** Cambio massimo ammesso dal server. */
export const MAX_RATE = 1_000_000;

export interface Rate {
  /** Cambio × 10^8, intero esatto. */
  scaled: bigint;
  /** Forma decimale canonica con il punto ("0.9225"), senza zeri finali. */
  text: string;
}

export type RateParse = { rate: Rate; error?: undefined } | { rate: null; error: string };

function canonical(units: string, decimals: string): string {
  const u = units.replace(/^0+(?=\d)/, '') || '0';
  const d = decimals.replace(/0+$/, '');
  return d ? `${u}.${d}` : u;
}

/**
 * Cambio scritto dall'utente ("0,9225" o "0.9225") → intero scalato. Un solo separatore decimale
 * (virgola o punto), niente separatori delle migliaia, al massimo 8 decimali, maggiore di zero.
 */
export function parseRate(input: string): RateParse {
  const invalid = (error: string): RateParse => ({ rate: null, error });
  const s = input.replace(/[\s\u00a0\u202f]/g, '');
  if (s === '') return invalid($localize`:@@domain.rate.empty:Scrivi il cambio, es. 0,9225.`);
  const m = /^(\d*)(?:[.,](\d*))?$/.exec(s);
  if (!m || !/\d/.test(s)) return invalid($localize`:@@domain.rate.notNumber:Il cambio è un numero con la virgola per i decimali, es. 0,9225.`);
  const units = m[1] || '0';
  const decimals = m[2] ?? '';
  if (decimals.length > RATE_DECIMALS) return invalid($localize`:@@domain.rate.tooManyDecimals:Il cambio ha al massimo ${RATE_DECIMALS}:maxDecimals: decimali.`);
  if (units.replace(/^0+/, '').length > 7) return invalid($localize`:@@domain.rate.tooBig:Cambio troppo grande: il massimo è 1.000.000.`);
  const scaled = BigInt(units) * RATE_SCALE + BigInt(decimals.padEnd(RATE_DECIMALS, '0') || '0');
  if (scaled <= 0n) return invalid($localize`:@@domain.rate.notPositive:Il cambio deve essere maggiore di zero.`);
  if (scaled > BigInt(MAX_RATE) * RATE_SCALE) return invalid($localize`:@@domain.rate.tooBig:Cambio troppo grande: il massimo è 1.000.000.`);
  return { rate: { scaled, text: canonical(units, decimals) } };
}

/**
 * Cambio ricevuto dall'API (numero JSON) → forma decimale esatta. Il server lo salva con 8 decimali e al
 * massimo 15 cifre significative, che un numero JSON conserva senza perdite: toFixed(8) restituisce
 * esattamente il decimale salvato (String() userebbe la notazione esponenziale per i valori piccoli).
 */
export function rateFromApi(value: number | null | undefined): Rate | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return parseRate(value.toFixed(RATE_DECIMALS)).rate;
}

/** Cambio da mettere in un campo di testo ("0,9225"). */
export function rateToInput(rate: Rate): string {
  return rate.text.replace('.', ',');
}

/**
 * Totale nella valuta del gruppo: round(originale × cambio), metà lontano da zero, aritmetica intera esatta.
 * Identico a SplitCalculator.ConvertTotal.
 */
export function convertTotal(originalCents: number, rate: Rate): number {
  if (!Number.isSafeInteger(originalCents) || originalCents < 0) throw new RangeError('originalCents');
  if (rate.scaled <= 0n) throw new RangeError('rate');
  const product = BigInt(originalCents) * rate.scaled;
  // Importo e cambio non sono negativi: metà lontano da zero = aggiungere mezza unità e troncare.
  const rounded = (product + RATE_SCALE / 2n) / RATE_SCALE;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Importo troppo grande');
  return Number(rounded);
}

/**
 * Ripartisce `totalCents` in proporzione a `parts` con il metodo dei resti più grandi (a parità di resto
 * vince il primo nell'ordine ricevuto; una parte a zero resta a zero). Identico a SplitCalculator.Proportional:
 * serve a convertire le quote di un movimento in valuta estera, ed è anche il calcolo di splitWeighted (split.ts).
 */
export function splitProportional(totalCents: number, parts: readonly number[]): number[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new RangeError('totalCents');
  if (parts.some((p) => !Number.isSafeInteger(p) || p < 0)) throw new RangeError('parts');
  const sum = parts.reduce((acc, p) => acc + BigInt(p), 0n);
  if (sum === 0n) {
    if (totalCents !== 0) throw new RangeError('parts');
    return parts.map(() => 0);
  }
  const total = BigInt(totalCents);
  const result: bigint[] = [];
  const remainders: bigint[] = [];
  let assigned = 0n;
  for (const p of parts) {
    const numerator = total * BigInt(p);
    const share = numerator / sum; // divisione intera, tronca come in C#
    result.push(share);
    remainders.push(numerator % sum);
    assigned += share;
  }
  const left = Number(total - assigned);
  const order = parts
    .map((_, i) => i)
    .sort((a, b) => (remainders[a] === remainders[b] ? a - b : remainders[a] > remainders[b] ? -1 : 1))
    .slice(0, left);
  for (const i of order) result[i] += 1n;
  return result.map((v) => Number(v));
}

/** Codice ISO 4217 scritto dall'utente → tre lettere maiuscole, o null se non lo è. */
export function normalizeCurrency(input: string): string | null {
  const code = input.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** Campi della valuta originale di un movimento (EntryDto o snapshot dello storico). */
export interface OriginalAmount {
  originalCurrency?: string | null;
  originalTotalCents?: number | null;
}

/** Il movimento è stato inserito in una valuta diversa da quella del gruppo. */
export function hasOriginal(e: OriginalAmount): e is { originalCurrency: string; originalTotalCents: number } {
  return typeof e.originalCurrency === 'string' && e.originalCurrency !== '' && typeof e.originalTotalCents === 'number';
}

/** "50,00 USD · 46,13 €": importo originale accanto a quello convertito; solo il secondo se non c'è valuta estera. */
export function formatWithOriginal(e: OriginalAmount & { totalCents: number }, groupCurrency: string): string {
  const converted = formatCents(e.totalCents, groupCurrency);
  return hasOriginal(e) ? `${formatCents(e.originalTotalCents, e.originalCurrency)} · ${converted}` : converted;
}
