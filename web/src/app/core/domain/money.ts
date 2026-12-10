// Importi: l'API parla in centesimi interi. Qui solo aritmetica intera e manipolazione di stringhe,
// mai virgola mobile: 10^11 centesimi (il massimo ammesso) sta comodo nei Number interi sicuri (2^53).

/** Importo massimo di un movimento o di una quota (come Limits.MaxAmountCents lato server). */
export const MAX_AMOUNT_CENTS = 100_000_000_000;

const formatters = new Map<string, Intl.NumberFormat>();

function formatter(currency: string): Intl.NumberFormat {
  let f = formatters.get(currency);
  if (!f) {
    try {
      f = new Intl.NumberFormat('it-IT', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always' as unknown as boolean });
    } catch {
      // Valuta sconosciuta al browser: si mostra il codice ISO.
      f = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always' as unknown as boolean });
    }
    formatters.set(currency, f);
  }
  return f;
}

/** Stringa decimale esatta ("-1234.05") da centesimi interi. */
export function centsToDecimalString(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError('Importo non valido');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const units = Math.trunc(abs / 100); // divisione intera esatta: abs è un intero sicuro
  const rest = abs % 100;
  return `${sign}${units}.${rest.toString().padStart(2, '0')}`;
}

/**
 * Formato it-IT con valuta ("1234,50 €", "-0,07 €"). Intl.NumberFormat riceve una stringa decimale
 * esatta, quindi non c'è nessuna conversione in virgola mobile.
 */
export function formatCents(cents: number, currency = 'EUR'): string {
  const f = formatter(currency);
  // format(string) accetta decimali esatti (Intl.NumberFormat v3); il cast serve solo per i tipi.
  const text = f.format(centsToDecimalString(cents) as unknown as number);
  const withCurrency = f.resolvedOptions().style === 'currency' ? text : `${text} ${currency}`;
  // Segno meno tipografico (U+2212) al posto del trattino: più leggibile accanto a importi piccoli.
  return withCurrency.replace('-', '\u2212');
}

/** Valore da mettere in un campo di testo modificabile ("12,50", senza separatore delle migliaia). */
export function centsToInput(cents: number): string {
  return centsToDecimalString(cents).replace('.', ',');
}

export type AmountParse = { cents: number; error?: undefined } | { cents: null; error: string };

/**
 * Converte l'importo scritto dall'utente in centesimi, con regole senza ambiguità:
 * - la virgola è il separatore decimale ("12,5", "1.234,56");
 * - un punto è decimale solo se è l'unico separatore ed è seguito da 1 o 2 cifre ("12.5", "1234.56");
 * - i punti valgono come migliaia solo in gruppi corretti: parte intera di 1–3 cifre senza zero
 *   iniziale, poi gruppi di esattamente 3 cifre ("1.234", "1.234.567");
 * - tutto il resto ("0.125", "12.3456", "1.23.4", ",", "€") è rifiutato con un messaggio.
 * Ammessi anche spazi, "+" e il simbolo dell'euro ("€ 12", "12 €").
 */
export function parseAmount(input: string): AmountParse {
  const invalid = (error: string): AmountParse => ({ cents: null, error });
  let s = input.replace(/[\s\u00a0\u202f\u20ac]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  if (!/\d/.test(s)) return invalid($localize`:@@domain.amount.noDigits:Scrivi un importo in cifre, es. 12,50.`);
  if (s.startsWith('-') || s.startsWith('\u2212')) return invalid($localize`:@@domain.amount.negative:L'importo non può essere negativo.`);
  if (!/^[\d.,]+$/.test(s)) return invalid($localize`:@@domain.amount.invalidChars:Usa solo cifre, la virgola per i decimali e il punto per le migliaia.`);

  let units: string;
  let decimals = '';
  const commas = s.split(',').length - 1;
  if (commas > 1) return invalid($localize`:@@domain.amount.multipleCommas:Una sola virgola, per i decimali (es. 1.234,50).`);
  if (commas === 1) {
    [units, decimals] = s.split(',');
    if (decimals.includes('.')) return invalid($localize`:@@domain.amount.dotAfterComma:Dopo la virgola vanno solo i decimali (es. 1.234,50).`);
    if (units.includes('.') && !validThousands(units)) return invalid(thousandsError());
  } else {
    const dots = s.split('.').length - 1;
    if (dots === 1 && /^\d+\.\d{1,2}$/.test(s)) {
      // "12.5" o "12.50": punto decimale (tastiere che non hanno la virgola).
      [units, decimals] = s.split('.');
    } else if (dots === 0 || validThousands(s)) {
      units = s;
    } else if (dots === 1 && /^\d*\.\d{3,}$/.test(s)) {
      return invalid($localize`:@@domain.amount.ambiguous:Importo ambiguo: per i decimali usa la virgola (massimo due decimali, es. 12,50); per le migliaia gruppi di tre cifre (1.234).`);
    } else {
      return invalid(thousandsError());
    }
  }

  units = units.replace(/\./g, '');
  if (decimals.length > 2) return invalid($localize`:@@domain.amount.tooManyDecimals:Al massimo due decimali.`);
  if (units === '') units = '0';
  units = units.replace(/^0+(?=\d)/, '');
  const tooBig = invalid($localize`:@@domain.amount.tooBig:Importo troppo grande: il massimo è ${formatCents(MAX_AMOUNT_CENTS)}:max:.`);
  if (units.length > 10) return tooBig; // oltre 9.999.999.999 è comunque sopra il massimo
  const cents = Number(units) * 100 + Number(decimals.padEnd(2, '0'));
  return cents <= MAX_AMOUNT_CENTS ? { cents } : tooBig;
}

/** Centesimi, o null se il testo non è un importo valido (il motivo lo dà parseAmount). */
export function parseCents(input: string): number | null {
  return parseAmount(input).cents;
}

function thousandsError(): string {
  return $localize`:@@domain.amount.badThousands:Separatore delle migliaia non valido: usa gruppi di tre cifre (1.234.567) e la virgola per i decimali.`;
}

/** "1.234.567": parte intera di 1–3 cifre senza zero iniziale, poi gruppi di esattamente tre cifre. */
function validThousands(s: string): boolean {
  const groups = s.split('.');
  return groups.length > 1 && /^[1-9]\d{0,2}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g));
}
