// Importi: l'API parla in centesimi interi. Qui solo aritmetica intera e manipolazione di stringhe,
// mai virgola mobile: 10^11 centesimi (il massimo ammesso) sta comodo nei Number interi sicuri (2^53).

/** Importo massimo di un movimento o di una quota (come Limits.MaxAmountCents lato server). */
export const MAX_AMOUNT_CENTS = 100_000_000_000;

const formatters = new Map<string, Intl.NumberFormat>();

function formatter(currency: string): Intl.NumberFormat {
  let f = formatters.get(currency);
  if (!f) {
    try {
      f = new Intl.NumberFormat('it-IT', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch {
      // Valuta sconosciuta al browser: si mostra il codice ISO.
      f = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
  return f.resolvedOptions().style === 'currency' ? text : `${text} ${currency}`;
}

/** Valore da mettere in un campo di testo modificabile ("12,50", senza separatore delle migliaia). */
export function centsToInput(cents: number): string {
  return centsToDecimalString(cents).replace('.', ',');
}

/**
 * Converte l'importo scritto dall'utente in centesimi. Accetta "12", "12,5", "12,50", "1.234,56",
 * "1234.56", "€ 12", "12 €". Restituisce null se il testo non è un importo valido, negativo, con più
 * di due decimali o oltre il massimo ammesso.
 */
export function parseCents(input: string): number | null {
  let s = input.replace(/[\s\u00a0\u202f\u20ac]/g, '');
  if (s === '') return null;
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^[\d.,]+$/.test(s)) return null;

  let units: string;
  let decimals = '';
  const commas = s.split(',').length - 1;
  if (commas > 1) return null;
  if (commas === 1) {
    // Formato italiano: la virgola è il separatore decimale, i punti separano le migliaia.
    const [intPart, decPart] = s.split(',');
    if (!validThousands(intPart, '.')) return null;
    units = intPart.replace(/\./g, '');
    decimals = decPart;
  } else {
    const dots = s.split('.').length - 1;
    if (dots === 0) {
      units = s;
    } else if (dots === 1 && /\.\d{1,2}$/.test(s)) {
      // "12.5" o "12.50": punto decimale (tastiere che non hanno la virgola).
      [units, decimals] = s.split('.');
    } else if (validThousands(s, '.')) {
      units = s.replace(/\./g, '');
    } else {
      return null;
    }
  }

  if (units === '') units = '0';
  if (!/^\d+$/.test(units) || !/^\d{0,2}$/.test(decimals)) return null;
  units = units.replace(/^0+(?=\d)/, '');
  if (units.length > 10) return null; // oltre 9.999.999.999 è comunque sopra il massimo
  const cents = Number(units) * 100 + Number(decimals.padEnd(2, '0'));
  return cents <= MAX_AMOUNT_CENTS ? cents : null;
}

/** "1.234.567" (o "1234567"): gruppi da tre cifre dopo il primo. */
function validThousands(s: string, sep: string): boolean {
  if (!s.includes(sep)) return true;
  const groups = s.split(sep);
  return /^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g));
}
