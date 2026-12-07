import { fileNameFrom } from './download';
import { entryChanges } from '../audit/audit';

describe('fileNameFrom', () => {
  it('legge filename e filename*, ripulendo i caratteri pericolosi', () => {
    expect(fileNameFrom('attachment; filename=movimenti.csv', 'x')).toBe('movimenti.csv');
    expect(fileNameFrom('attachment; filename="a.json"; filename*=UTF-8\'\'spese%20%C3%A0.json', 'x')).toBe('spese à.json');
    expect(fileNameFrom('attachment; filename="../../etc/passwd"', 'x')).toBe('.._.._etc_passwd');
    expect(fileNameFrom(null, 'storico.csv')).toBe('storico.csv');
  });
});

describe('entryChanges', () => {
  it('elenca solo i campi cambiati', () => {
    const before = { description: 'Cena', totalCents: 1000, type: 'expense', shares: [{ memberName: 'A', amountCents: 1000 }] };
    const after = { ...before, totalCents: 1250, shares: [{ memberName: 'A', amountCents: 1250 }] };
    const changes = entryChanges(before, after, 'EUR').map((c) => c.label);
    expect(changes).toEqual(['Totale', 'Quote']);
  });
});
