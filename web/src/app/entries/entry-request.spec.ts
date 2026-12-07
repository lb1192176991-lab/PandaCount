import type { Entry } from '../core/http/api';
import {
  type EntryDraft,
  buildEntryRequest,
  currencyErrorOf,
  entryRemainder,
  fillFromEntry,
  foreignCurrencyOf,
  transferRequest,
} from './entry-request';

const anna = { id: 'a', name: 'Anna' };
const bruno = { id: 'b', name: 'Bruno' };
const carla = { id: 'c', name: 'Carla' };

const on = (amount = '', weight = 1) => ({ on: true, amount, weight });
const off = { on: false, amount: '', weight: 1 };

function draft(over: Partial<EntryDraft> = {}): EntryDraft {
  return {
    type: 'expense',
    description: 'Cena',
    amountText: '10',
    date: '2026-12-01',
    category: '',
    paidById: 'a',
    transferTo: null,
    mode: 'equal',
    members: [anna, bruno, carla],
    state: { a: on(), b: on(), c: on() },
    currencyText: 'EUR',
    rateText: '',
    groupCurrency: 'EUR',
    ...over,
  };
}

const nbsp = (s: string) => s.replace(/\u00a0/g, ' ');

describe('buildEntryRequest', () => {
  it('in parti uguali: solo i membri inclusi, senza importi', () => {
    expect(buildEntryRequest(draft({ state: { a: on(), b: off, c: on() }, category: ' Cibo ' }))).toEqual({
      date: '2026-12-01',
      type: 'expense',
      description: 'Cena',
      paidById: 'a',
      totalCents: 1000,
      category: 'Cibo',
      splitMode: 'equal',
      shares: [{ memberId: 'a' }, { memberId: 'c' }],
    });
  });

  it('per quote: il numero di quote di ciascuno', () => {
    const req = buildEntryRequest(draft({ mode: 'weights', state: { a: on('', 2), b: on('', 1), c: off } }));
    expect(req).toMatchObject({ splitMode: 'weights', shares: [{ memberId: 'a', weight: 2 }, { memberId: 'b', weight: 1 }] });
  });

  it('per importi: la somma deve tornare, le quote vuote valgono zero', () => {
    const ok = buildEntryRequest(draft({ mode: 'exact', state: { a: on('7,50'), b: on('2,50'), c: on('') } }));
    expect(ok).toMatchObject({
      splitMode: 'exact',
      shares: [
        { memberId: 'a', amountCents: 750 },
        { memberId: 'b', amountCents: 250 },
        { memberId: 'c', amountCents: 0 },
      ],
    });
    expect(buildEntryRequest(draft({ mode: 'exact', state: { a: on('7'), b: on('2'), c: off } }))).toBe(
      'La somma delle quote deve essere uguale al totale.',
    );
    expect(buildEntryRequest(draft({ mode: 'exact', state: { a: on('abc'), b: on('10'), c: off } }))).toBe(
      'Una delle quote non è un importo valido.',
    );
  });

  it('rimborso semplice: tutto il totale a una persona, con la categoria salvata', () => {
    const req = buildEntryRequest(draft({ type: 'transfer', description: ' Rimborso ', transferTo: 'b', category: 'ignorata' }), {
      keptCategory: 'Casa',
    });
    expect(req).toEqual({
      date: '2026-12-01',
      type: 'transfer',
      description: 'Rimborso',
      paidById: 'a',
      totalCents: 1000,
      category: 'Casa',
      splitMode: 'exact',
      shares: [{ memberId: 'b', amountCents: 1000 }],
    });
    expect(buildEntryRequest(draft({ type: 'transfer', transferTo: '' }))).toBe('Scegli a chi vanno i soldi.');
  });

  it('valuta estera: valuta e cambio originali, importi da convertire sul server', () => {
    const req = buildEntryRequest(draft({ currencyText: 'usd', rateText: '0,9225' }));
    expect(req).toMatchObject({ totalCents: 1000, originalCurrency: 'USD', exchangeRate: 0.9225 });
    expect(buildEntryRequest(draft({ currencyText: 'USD', rateText: '' }))).toEqual(expect.any(String));
    expect(buildEntryRequest(draft({ currencyText: 'US' }))).toBe('La valuta è un codice di tre lettere, es. USD.');
    expect(nbsp(buildEntryRequest(draft({ amountText: '1000000000', currencyText: 'USD', rateText: '2' })) as string)).toBe(
      'Importo convertito troppo grande: il massimo è 1.000.000.000,00 €.',
    );
  });

  it('expectedVersion solo se indicata', () => {
    expect(buildEntryRequest(draft(), { expectedVersion: 3 })).toMatchObject({ expectedVersion: 3 });
    expect(buildEntryRequest(draft(), { expectedVersion: null })).not.toHaveProperty('expectedVersion');
  });

  it('il primo errore, nell’ordine dei campi', () => {
    expect(buildEntryRequest(draft({ description: '  ' }))).toBe('Scrivi una descrizione.');
    expect(buildEntryRequest(draft({ amountText: '' }))).toEqual(expect.any(String));
    expect(buildEntryRequest(draft({ amountText: '0' }))).toBe("L'importo deve essere maggiore di zero.");
    expect(buildEntryRequest(draft({ paidById: '' }))).toBe('Scegli chi ha pagato.');
    expect(buildEntryRequest(draft({ date: '' }))).toBe('Scegli una data.');
    expect(buildEntryRequest(draft({ state: { a: off, b: off, c: off } }))).toBe('Scegli almeno una persona.');
  });
});

describe('transferRequest', () => {
  it('una sola quota esatta pari al totale', () => {
    expect(transferRequest({ date: '2026-12-01', description: 'Rimborso', paidById: 'a', totalCents: 500 }, 'b')).toEqual({
      date: '2026-12-01',
      type: 'transfer',
      description: 'Rimborso',
      paidById: 'a',
      totalCents: 500,
      splitMode: 'exact',
      shares: [{ memberId: 'b', amountCents: 500 }],
    });
  });
});

describe('valuta del form', () => {
  it('estera solo se diversa da quella del gruppo e valida', () => {
    expect(foreignCurrencyOf('usd', 'EUR')).toBe('USD');
    expect(foreignCurrencyOf('eur', 'EUR')).toBeNull();
    expect(foreignCurrencyOf('US', 'EUR')).toBeNull();
    expect(currencyErrorOf('')).toBe('');
    expect(currencyErrorOf('US')).not.toBe('');
  });
});

describe('entryRemainder', () => {
  const text = (d: EntryDraft, cur = 'EUR') => {
    const r = entryRemainder(d, cur);
    return { ...r, main: nbsp(r.main), sub: nbsp(r.sub) };
  };

  it('senza importo, senza persone, rimborso', () => {
    expect(text(draft({ amountText: '' }))).toEqual({ main: "Inserisci l'importo", sub: '', tone: 'neutral' });
    expect(text(draft({ state: { a: off, b: off, c: off } })).tone).toBe('warn');
    expect(text(draft({ type: 'transfer', transferTo: 'b' }))).toEqual({ main: 'Anna dà 10,00 € a Bruno', sub: '', tone: 'ok' });
    expect(text(draft({ type: 'transfer', transferTo: '' })).main).toBe('Scegli a chi vanno i soldi');
  });

  it('in parti uguali: quota a testa e a chi va il resto', () => {
    expect(text(draft())).toEqual({ main: '3,33 € a testa · 3 persone', sub: 'Resto di 1 cent: +1 cent a Anna', tone: 'ok' });
    expect(text(draft({ amountText: '9' })).sub).toBe('Nessun resto da assegnare');
  });

  it('per importi: quanto manca o quanto avanza', () => {
    expect(text(draft({ mode: 'exact', state: { a: on('4'), b: on('1'), c: off } }))).toEqual({
      main: 'Da assegnare: 5,00 €',
      sub: 'Assegnati 5,00 € su 10,00 €',
      tone: 'error',
    });
    expect(text(draft({ mode: 'exact', state: { a: on('8'), b: on('4'), c: off } })).main).toBe('Assegnati 2,00 € in più');
    expect(text(draft({ mode: 'exact', state: { a: on('8'), b: on('2'), c: off } }))).toEqual({
      main: 'Tutto assegnato',
      sub: '10,00 € tra 2 persone',
      tone: 'ok',
    });
  });

  it('per quote: totale delle quote, nella valuta in cui si scrive', () => {
    expect(text(draft({ mode: 'weights', state: { a: on('', 2), b: on('', 1), c: off } }), 'USD').main).toBe('3 quote tra 2 persone');
  });
});

describe('fillFromEntry', () => {
  const entry = (over: Partial<Entry>): Entry =>
    ({
      id: 'e1',
      type: 'expense',
      description: 'Cena',
      date: '2026-12-01',
      category: null,
      paidById: 'a',
      totalCents: 1000,
      shares: [],
      ...over,
    }) as Entry;

  it('quote uguali: riapre «In parti uguali» con i soli partecipanti', () => {
    const f = fillFromEntry(
      entry({
        shares: [
          { memberId: 'a', memberName: 'Anna', amountCents: 500 },
          { memberId: 'b', memberName: 'Bruno', amountCents: 500 },
        ],
      }),
      [anna, bruno, carla],
      'EUR',
    );
    expect(f.mode).toBe('equal');
    expect(f.manualShares).toBe(false);
    expect(f.amountText).toBe('10,00');
    expect(f.state).toEqual({ a: on('5,00'), b: on('5,00'), c: off });
    expect(f.currencyText).toBe('EUR');
  });

  it('quote diverse: «Importi», scritte a mano', () => {
    const f = fillFromEntry(
      entry({
        shares: [
          { memberId: 'a', memberName: 'Anna', amountCents: 700 },
          { memberId: 'b', memberName: 'Bruno', amountCents: 300 },
        ],
      }),
      [anna, bruno],
      'EUR',
    );
    expect(f.mode).toBe('exact');
    expect(f.manualShares).toBe(true);
  });

  it('rimborsi: uno solo che riceve, oppure più destinatari con le quote', () => {
    const single = fillFromEntry(entry({ type: 'transfer', shares: [{ memberId: 'b', memberName: 'Bruno', amountCents: 1000 }] }), [anna, bruno], 'EUR');
    expect(single).toMatchObject({ transferTo: 'b', multiTransfer: false, mode: 'exact' });
    const multi = fillFromEntry(
      entry({
        type: 'transfer',
        shares: [
          { memberId: 'b', memberName: 'Bruno', amountCents: 500 },
          { memberId: 'c', memberName: 'Carla', amountCents: 500 },
        ],
      }),
      [anna, bruno, carla],
      'EUR',
    );
    expect(multi).toMatchObject({ transferTo: '', multiTransfer: true, mode: 'exact' });
  });

  it('valuta estera: totale e quote originali con il cambio salvato', () => {
    const f = fillFromEntry(
      entry({
        totalCents: 923,
        originalCurrency: 'USD',
        originalTotalCents: 1000,
        exchangeRate: 0.9225,
        shares: [{ memberId: 'a', memberName: 'Anna', amountCents: 923, originalAmountCents: 1000 }],
      }),
      [anna],
      'EUR',
    );
    expect(f).toMatchObject({ amountText: '10,00', currencyText: 'USD', rateText: '0,9225', state: { a: on('10,00') } });
  });
});
