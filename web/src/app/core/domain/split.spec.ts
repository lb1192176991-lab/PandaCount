import vectors from '../../../../../docs/split-vectors.json';
import { compareGuid, compareOrdinal, previewSplit, serverOrder, splitEqual, splitWeighted } from './split';

// Stessi casi di tests/PandaCount.Tests/UnitTests.cs (SplitCalculatorTests).
describe('splitEqual (come SplitCalculator.Equal)', () => {
  it('resto ai primi partecipanti', () => {
    expect(splitEqual(100, 3)).toEqual([34, 33, 33]);
    expect(splitEqual(10, 4)).toEqual([3, 3, 2, 2]);
    expect(splitEqual(1, 3)).toEqual([1, 0, 0]);
  });

  it.each([
    [100, 3],
    [5701, 7],
    [1, 13],
    [999_999_999, 11],
  ])('somma sempre il totale (%i / %i)', (total, n) => {
    expect(splitEqual(total, n).reduce((a, b) => a + b, 0)).toBe(total);
  });

  it('rifiuta argomenti non validi', () => {
    expect(() => splitEqual(100, 0)).toThrow();
    expect(() => splitEqual(-1, 2)).toThrow();
  });
});

describe('splitWeighted (come SplitCalculator.Weighted)', () => {
  it('resti più grandi', () => {
    expect(splitWeighted(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(splitWeighted(1000, [2, 1])).toEqual([667, 333]);
    expect(splitWeighted(12345, [3, 7, 1, 9]).reduce((a, b) => a + b, 0)).toBe(12345);
  });

  it('a parità di resto vince il primo; nessun overflow con importi e pesi massimi', () => {
    expect(splitWeighted(5, [1, 1, 1, 1])).toEqual([2, 1, 1, 1]);
    const big = splitWeighted(100_000_000_000, [1_000_000, 999_999, 3]);
    expect(big.reduce((a, b) => a + b, 0)).toBe(100_000_000_000);
    expect(big).toEqual([49_999_950_000, 49_999_900_000, 150_000]); // verificato con aritmetica intera esatta
  });

  it('rifiuta pesi non validi', () => {
    expect(() => splitWeighted(100, [])).toThrow();
    expect(() => splitWeighted(100, [1, 0])).toThrow();
  });
});

describe('ordine del server', () => {
  it('ordinale: unità UTF-16, maiuscole prima delle minuscole', () => {
    expect(compareOrdinal('Bruno', 'anna')).toBeLessThan(0);
    expect(compareOrdinal('ANNA', 'anna')).toBeLessThan(0);
    expect(compareOrdinal('Zoe', 'Ábaco')).toBeLessThan(0); // 'Á' (U+00C1) viene dopo 'Z'
    expect(compareOrdinal('Ann', 'Anna')).toBeLessThan(0);
    expect(compareOrdinal('Simone', 'Sıla')).toBeLessThan(0); // 'ı' (U+0131) dopo 'm'
  });

  it('Sıla e Simone, 10,01 € in parti uguali: il centesimo va a Simone come sul server', () => {
    const p = previewSplit('equal', 1001, [
      { id: 'a0000000-0000-4000-8000-000000000002', name: 'Sıla' },
      { id: 'b0000000-0000-4000-8000-000000000001', name: 'Simone' },
    ]);
    expect(p.roundingMemberIds).toEqual(['b0000000-0000-4000-8000-000000000001']);
  });

  it('a parità di nome decide l\'id (ordine di Guid.CompareTo)', () => {
    expect(compareGuid('0000000a-0000-0000-0000-000000000000', '00000009-ffff-0000-0000-000000000000')).toBeGreaterThan(0);
    const members = [
      { id: 'b0000000-0000-0000-0000-000000000000', name: 'Carla' },
      { id: 'a0000000-0000-0000-0000-000000000000', name: 'Carla' },
      { id: 'c0000000-0000-0000-0000-000000000000', name: 'Anna' },
    ];
    expect(serverOrder(members).map((m) => m.id[0])).toEqual(['c', 'a', 'b']);
  });
});

// Vettori generati dal backend (tests/PandaCount.Tests/SplitVectorsTests.cs): stesso ordine e stessi importi.
describe('parità con SplitCalculator (docs/split-vectors.json)', () => {
  it('contiene i casi difficili', () => {
    expect(vectors.length).toBeGreaterThan(5);
  });
  for (const c of vectors) {
    it(c.name, () => {
      const participants = c.members.map((m, i) => ({ ...m, weight: c.weights?.[i] ?? null }));
      const p = previewSplit(c.mode as 'equal' | 'weights', c.totalCents, participants);
      expect(p.lines.map((l) => l.memberId)).toEqual(c.order);
      const amounts = c.amounts as unknown as Record<string, number>;
      expect(Object.fromEntries(p.lines.map((l) => [l.memberId, l.amountCents]))).toEqual(amounts);
    });
  }
});

describe('previewSplit', () => {
  const people = [
    { id: '3', name: 'Panda' },
    { id: '1', name: 'Bella' },
    { id: '2', name: 'Gio' },
  ];

  it('uguale: resto al primo per nome, come il server', () => {
    const p = previewSplit('equal', 1000, people);
    expect(p.lines).toEqual([
      { memberId: '1', amountCents: 334 },
      { memberId: '2', amountCents: 333 },
      { memberId: '3', amountCents: 333 },
    ]);
    expect(p.roundingCents).toBe(1);
    expect(p.roundingMemberIds).toEqual(['1']);
    expect(p.unassignedCents).toBe(0);
  });

  it('importi: mostra quanto resta da assegnare (anche negativo)', () => {
    const withAmounts = people.map((m, i) => ({ ...m, amountCents: [300, 200, null][i] }));
    expect(previewSplit('exact', 1000, withAmounts).unassignedCents).toBe(500);
    expect(previewSplit('exact', 400, withAmounts).unassignedCents).toBe(-100);
  });

  it('quote: pesi con resti più grandi', () => {
    const weighted = people.map((m) => ({ ...m, weight: m.name === 'Gio' ? 2 : 1 }));
    const p = previewSplit('weights', 1000, weighted);
    expect(p.lines.map((l) => l.amountCents)).toEqual([250, 500, 250]);
    expect(p.roundingCents).toBe(0);
  });

  it('nessun partecipante: tutto da assegnare', () => {
    expect(previewSplit('equal', 500, []).unassignedCents).toBe(500);
  });
});
