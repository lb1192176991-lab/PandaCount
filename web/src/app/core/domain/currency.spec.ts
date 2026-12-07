import vectors from '../../../../../docs/currency-vectors.json';
import {
  convertTotal,
  formatWithOriginal,
  hasOriginal,
  normalizeCurrency,
  parseRate,
  rateFromApi,
  rateToInput,
  splitProportional,
} from './currency';

const rate = (text: string) => {
  const r = parseRate(text).rate;
  if (!r) throw new Error(`cambio non valido: ${text}`);
  return r;
};

describe('parseRate', () => {
  it('virgola o punto come separatore decimale, forma canonica senza zeri inutili', () => {
    expect(rate('0,9225')).toEqual({ scaled: 92_250_000n, text: '0.9225' });
    expect(rate('0.9225').scaled).toBe(92_250_000n);
    expect(rate(' 1 ').text).toBe('1');
    expect(rate('001,50').text).toBe('1.5');
    expect(rate(',5').text).toBe('0.5');
    expect(rate('7.').text).toBe('7');
    expect(rate('0,00000001').scaled).toBe(1n);
    expect(rate('1000000').scaled).toBe(100_000_000_000_000n);
  });

  it.each(['', ' ', 'abc', '1,2,3', '1.234,5', '-1', '0', '0,0', '0,000000001', '1000000,00000001', '10000000', ',', '1e3'])(
    'rifiuta «%s» con un messaggio',
    (text) => {
      const r = parseRate(text);
      expect(r.rate).toBeNull();
      expect(r.error).toBeTruthy();
    },
  );
});

describe('rateFromApi', () => {
  it.each([
    [0.9225, '0.9225'],
    [0.1, '0.1'],
    [1.23456789, '1.23456789'],
    [0.00000001, '0.00000001'], // String(1e-8) sarebbe "1e-8"
    [1000000, '1000000'],
    [999999.99999999, '999999.99999999'],
    [0.0062, '0.0062'],
    [0.99999999, '0.99999999'],
  ])('%d → "%s" senza perdite', (value, text) => {
    expect(rateFromApi(value)?.text).toBe(text);
  });

  it('valori mancanti o non validi → null', () => {
    expect(rateFromApi(null)).toBeNull();
    expect(rateFromApi(undefined)).toBeNull();
    expect(rateFromApi(0)).toBeNull();
    expect(rateFromApi(Number.NaN)).toBeNull();
  });

  it('il cambio riletto dall\'API e rimandato come numero JSON è lo stesso decimale', () => {
    for (const text of ['0.9225', '0.1', '1.23456789', '0.00000001', '999999.99999999', '123456.7890123']) {
      const sent = Number(rate(text).text); // quello che parte nel corpo JSON
      expect(rateFromApi(sent)?.text).toBe(text);
    }
  });

  it('rateToInput usa la virgola', () => {
    expect(rateToInput(rate('0.9225'))).toBe('0,9225');
    expect(rateToInput(rate('2'))).toBe('2');
  });
});

describe('convertTotal (come SplitCalculator.ConvertTotal)', () => {
  it('metà lontano da zero, senza virgola mobile', () => {
    expect(convertTotal(5000, rate('0.9225'))).toBe(4613); // 46,125 → 46,13
    expect(convertTotal(1, rate('0.5'))).toBe(1);
    expect(convertTotal(1, rate('0.49'))).toBe(0);
    expect(convertTotal(2010, rate('0.1'))).toBe(201);
    // In virgola mobile 1.005 × 100 = 100.49999…: qui il risultato è esatto.
    expect(convertTotal(100, rate('1.005'))).toBe(101);
    expect(convertTotal(0, rate('3'))).toBe(0);
  });

  it('rifiuta argomenti non validi', () => {
    expect(() => convertTotal(-1, rate('1'))).toThrow();
    expect(() => convertTotal(1.5, rate('1'))).toThrow();
  });
});

describe('splitProportional (come SplitCalculator.Proportional)', () => {
  it('resti più grandi, a parità vince il primo, la somma è il totale', () => {
    expect(splitProportional(51, [50, 50])).toEqual([26, 25]);
    expect(splitProportional(51, [50, 0, 50])).toEqual([26, 0, 25]);
    expect(splitProportional(9225, [3333, 3333, 3334])).toEqual([3075, 3075, 3075]);
    expect(splitProportional(0, [0, 0])).toEqual([0, 0]);
    expect(splitProportional(0, [10, 20])).toEqual([0, 0]);
  });

  it('rifiuta parti negative e un totale da dividere su parti tutte a zero', () => {
    expect(() => splitProportional(10, [0, 0])).toThrow();
    expect(() => splitProportional(10, [5, -1])).toThrow();
    expect(() => splitProportional(-1, [1])).toThrow();
  });
});

// Vettori generati dal backend (tests/PandaCount.Tests, UPDATE_VECTORS=1): stessi totali e stesse quote.
describe('parità con SplitCalculator (docs/currency-vectors.json)', () => {
  it('contiene i casi difficili', () => {
    expect(vectors.length).toBeGreaterThan(10);
  });
  for (const c of vectors) {
    it(c.name, () => {
      const r = rate(c.exchangeRate);
      const total = convertTotal(c.originalTotalCents, r);
      expect(total).toBe(c.totalCents);
      const shares = splitProportional(total, c.originalShares);
      expect(shares).toEqual(c.shares);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(c.totalCents);
      // Il cambio fa il giro dell'API (numero JSON) senza cambiare.
      expect(rateFromApi(Number(c.exchangeRate))?.scaled).toBe(r.scaled);
    });
  }
});

describe('valuta originale di un movimento', () => {
  it('normalizeCurrency: tre lettere, in maiuscolo', () => {
    expect(normalizeCurrency(' usd ')).toBe('USD');
    expect(normalizeCurrency('US')).toBeNull();
    expect(normalizeCurrency('US1')).toBeNull();
    expect(normalizeCurrency('')).toBeNull();
  });

  it('formatWithOriginal: originale accanto al convertito, o solo il totale', () => {
    const nbsp = /\u00a0/g;
    expect(formatWithOriginal({ totalCents: 4613, originalCurrency: 'USD', originalTotalCents: 5000 }, 'EUR').replace(nbsp, ' ')).toBe(
      '50,00 USD · 46,13 €',
    );
    expect(formatWithOriginal({ totalCents: 4613 }, 'EUR').replace(nbsp, ' ')).toBe('46,13 €');
    // Record salvati offline prima della valuta estera: i campi mancano del tutto.
    expect(hasOriginal({})).toBe(false);
    expect(hasOriginal({ originalCurrency: null, originalTotalCents: null })).toBe(false);
  });
});
