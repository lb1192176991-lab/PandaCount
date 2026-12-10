import { MAX_AMOUNT_CENTS, centsToDecimalString, centsToInput, formatCents, parseAmount, parseCents } from './money';

const nbsp = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ');

describe('parseCents', () => {
  it.each([
    ['12', 1200],
    ['12,5', 1250],
    ['12,50', 1250],
    ['0,07', 7],
    [',5', 50],
    ['1.234,56', 123456],
    ['1.234.567', 123456700],
    ['1234.56', 123456],
    ['12.5', 1250],
    ['1.234', 123400],
    ['€ 12,00', 1200],
    ['12 €', 1200],
    ['  33,30  ', 3330],
    ['+5', 500],
    ['0', 0],
    ['007,10', 710],
    ['1.000.000.000', MAX_AMOUNT_CENTS],
    // valori che in virgola mobile danno errori di arrotondamento: qui restano esatti
    ['0,1', 10],
    ['1,15', 115],
    ['4,35', 435],
    ['1,00', 100],
    ['12,', 1200],
    ['0.12', 12],
    ['1.000,5', 100050],
  ])('"%s" → %i centesimi', (input, cents) => {
    expect(parseCents(input)).toBe(cents);
  });

  it.each([
    '', ' ', 'abc', '-5', '12,345', '1,2,3', '12.345,6.7', '1.23.4', '12,5a', '1.000.000.000,01', '99999999999', '1e3', 'NaN', '12..5',
    // ambigui o malformati
    '0.125', '12.3456', '.125', ',', '.', '€', '+', '0.123', '01.234', '1234.567', '1.2345', '1.23,4', '1,005', '12,3.4', '1.234.56',
  ])(
    'rifiuta "%s"',
    (input) => {
      expect(parseCents(input)).toBeNull();
    },
  );
});

describe('parseAmount', () => {
  it('spiega perché un importo è rifiutato', () => {
    expect(parseAmount('0.125').error).toContain('ambiguo');
    expect(parseAmount(',').error).toContain('cifre');
    expect(parseAmount('1,005').error).toContain('due decimali');
    expect(parseAmount('01.234').error).toContain('migliaia');
    expect(parseAmount('-5').error).toContain('negativo');
    expect(parseAmount('−5').error).toContain('negativo');
    expect(parseAmount('99999999999').error).toContain('troppo grande');
    expect(parseAmount('12,50')).toEqual({ cents: 1250 });
  });
});

describe('formatCents', () => {
  it('formatta in it-IT con l\'euro, senza virgola mobile', () => {
    expect(nbsp(formatCents(1250))).toBe('12,50 €');
    expect(nbsp(formatCents(7))).toBe('0,07 €');
    expect(nbsp(formatCents(-6212))).toBe('−62,12 €');
    expect(nbsp(formatCents(0))).toBe('0,00 €');
    expect(nbsp(formatCents(123456789))).toBe('1.234.567,89 €');
    expect(nbsp(formatCents(MAX_AMOUNT_CENTS))).toBe('1.000.000.000,00 €');
  });

  it('usa il separatore delle migliaia anche sotto le 10.000 unità', () => {
    expect(nbsp(formatCents(102164))).toBe('1.021,64 €');
    expect(nbsp(formatCents(100000))).toBe('1.000,00 €');
  });

  it('stringa decimale esatta e valore per i campi', () => {
    expect(centsToDecimalString(-5)).toBe('-0.05');
    expect(centsToDecimalString(10863)).toBe('108.63');
    expect(centsToInput(1250)).toBe('12,50');
    expect(() => centsToDecimalString(0.5)).toThrow();
  });

  it('andata e ritorno', () => {
    for (const c of [0, 1, 99, 100, 101, 5701, 123456, MAX_AMOUNT_CENTS]) expect(parseCents(centsToInput(c))).toBe(c);
  });
});
