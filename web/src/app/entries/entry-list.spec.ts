import type { Entry } from '../core/http/api';
import { groupByMonth, mergeById } from './entry-list';

const entry = (id: string, date: string, totalCents: number, type: Entry['type'] = 'expense'): Entry =>
  ({ id, date, type, totalCents, deletedAt: null, shares: [] }) as unknown as Entry;

describe('elenco movimenti', () => {
  it('il totale di un mese a cavallo di due pagine viene dal server, non dalla sola pagina caricata', () => {
    // Pagina 1: solo una parte delle spese di novembre.
    const page = [entry('a', '2026-12-01', 100), entry('b', '2026-11-30', 200)];
    const totals = new Map([
      ['2026-12', 100],
      ['2026-11', 900],
    ]);
    expect(groupByMonth(page, totals).map((g) => [g.month, g.expensesCents])).toEqual([
      ['2026-12', 100],
      ['2026-11', 900],
    ]);
    // Senza totali dal server si somma quello che c'è (solo spese non cancellate).
    expect(groupByMonth([...page, entry('c', '2026-11-02', 50, 'income')], null).map((g) => g.expensesCents)).toEqual([100, 200]);
  });

  it('caricando altre pagine i movimenti già presenti non si duplicano', () => {
    const first = [entry('a', '2026-12-02', 1), entry('b', '2026-12-01', 1)];
    // Un movimento nuovo ha spostato "b" nella pagina successiva.
    const second = [entry('b', '2026-12-01', 1), entry('c', '2026-11-30', 1), entry('c', '2026-11-30', 1)];
    expect(mergeById(first, second).map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });
});
