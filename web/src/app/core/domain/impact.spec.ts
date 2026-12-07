import { type ImpactEntry, selfImpact } from './impact';

const entry = (over: Partial<ImpactEntry>): ImpactEntry => ({
  type: 'expense',
  paidById: 'a',
  totalCents: 3000,
  shares: [
    { memberId: 'a', amountCents: 1000 },
    { memberId: 'b', amountCents: 1000 },
    { memberId: 'c', amountCents: 1000 },
  ],
  ...over,
});

const text = (e: ImpactEntry, me: string | null) => {
  const r = selfImpact(e, me, 'EUR');
  return r && { ...r, text: r.text.replace(/\u00a0/g, ' ') };
};

describe('selfImpact', () => {
  it('spesa: chi paga riceve il resto, gli altri vedono la loro quota', () => {
    expect(text(entry({}), 'a')).toEqual({ text: 'ti devono 20,00 €', positive: true });
    expect(text(entry({}), 'b')).toEqual({ text: 'la tua quota: 10,00 €', positive: false });
  });

  it('entrata: il segno si inverte', () => {
    expect(text(entry({ type: 'income' }), 'a')).toEqual({ text: 'la tua quota: 20,00 €', positive: false });
    expect(text(entry({ type: 'income' }), 'b')).toEqual({ text: 'ti devono 10,00 €', positive: true });
  });

  it('rimborso: dato o ricevuto', () => {
    const t = entry({ type: 'transfer', totalCents: 500, shares: [{ memberId: 'b', amountCents: 500 }] });
    expect(text(t, 'a')).toEqual({ text: 'hai dato 5,00 €', positive: true });
    expect(text(t, 'b')).toEqual({ text: 'hai ricevuto 5,00 €', positive: false });
  });

  it('in pari, non coinvolto, eliminato o nessun nome scelto', () => {
    expect(text(entry({ totalCents: 1000, shares: [{ memberId: 'a', amountCents: 1000 }] }), 'a')).toEqual({ text: 'in pari', positive: false });
    expect(text(entry({}), 'd')).toBeNull();
    expect(text(entry({ deletedAt: '2026-12-01T10:00:00Z' }), 'a')).toBeNull();
    expect(text(entry({}), null)).toBeNull();
  });
});
