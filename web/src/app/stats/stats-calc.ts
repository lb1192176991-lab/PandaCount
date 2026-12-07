import type { Entry, Member, Schemas } from '../core/http/api';

// Statistiche: periodo scelto nella pagina, misure dei grafici e, senza rete, lo stesso calcolo di
// GET /api/stats sui movimenti salvati sul dispositivo. Solo aritmetica intera sui centesimi.

export type Stats = Schemas['StatsDto'];
export type MonthStat = Schemas['MonthStatDto'];

export type PeriodKind = 'all' | 'year' | 'month' | 'range';

export interface Period {
  /** "AAAA-MM-GG" compreso, o null se senza limite. */
  from: string | null;
  to: string | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Ultimo giorno del mese (mese 1–12), con gli anni bisestili. */
export function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Estremi del periodo scelto. `today` è "AAAA-MM-GG" nel fuso del dispositivo. Per "intervallo" valgono le
 * date scritte dall'utente (quelle incomplete non limitano).
 */
export function periodRange(kind: PeriodKind, today: string, from = '', to = ''): Period {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  switch (kind) {
    case 'all':
      return { from: null, to: null };
    case 'year':
      return { from: `${year}-01-01`, to: `${year}-12-31` };
    case 'month':
      return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(lastDayOfMonth(year, month))}` };
    case 'range':
      return { from: DAY.test(from) ? from : null, to: DAY.test(to) ? to : null };
  }
}

/** Larghezza (o altezza) di una barra in percentuale intera del massimo; una barra non nulla si vede sempre. */
export function barPercent(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.min(100, Math.max(2, Math.round((value * 100) / max)));
}

/** Parte di un totale in percentuale intera (0 se il totale è zero). */
export function sharePercent(value: number, total: number): number {
  return total > 0 ? Math.round((value * 100) / total) : 0;
}

/** Media in centesimi interi, metà lontano da zero (come il server). */
export function averageCents(totalCents: number, count: number): number {
  return count > 0 ? Math.floor((2 * totalCents + count) / (2 * count)) : 0;
}

/** Mesi dal primo all'ultimo senza buchi: un mese senza movimenti è una barra a zero, non un mese che manca. */
export function fillMonths(months: readonly MonthStat[]): MonthStat[] {
  if (!months.length) return [];
  const byMonth = new Map(months.map((m) => [m.month, m]));
  const sorted = [...byMonth.keys()].sort();
  const last = sorted[sorted.length - 1];
  let year = Number(sorted[0].slice(0, 4));
  let month = Number(sorted[0].slice(5, 7));
  const out: MonthStat[] = [];
  for (;;) {
    const key = `${year}-${pad(month)}`;
    out.push(byMonth.get(key) ?? { month: key, expensesCents: 0, expenseCount: 0, incomeCents: 0, incomeCount: 0 });
    if (key >= last) return out;
    if (++month > 12) {
      month = 1;
      year++;
    }
  }
}

const monthShortFmt = new Intl.DateTimeFormat('it-IT', { month: 'short', year: '2-digit', timeZone: 'UTC' });

/** "2026-12" → "dic 26" (etichette dell'andamento per mese). */
export function formatMonthShort(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  return m ? monthShortFmt.format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1))) : month;
}

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Le statistiche di GET /api/stats calcolate dai movimenti salvati (uso offline): stesse regole e stesso ordine.
 * Contano i movimenti non eliminati del periodo; spese = expense, entrate a parte, trasferimenti fuori dagli importi.
 */
export function computeStats(entries: readonly Entry[], members: readonly Member[], currency: string, period: Period): Stats {
  const inPeriod = entries.filter(
    (e) => !e.deletedAt && (period.from === null || e.date >= period.from) && (period.to === null || e.date <= period.to),
  );
  const expenses = inPeriod.filter((e) => e.type === 'expense');
  const income = inPeriod.filter((e) => e.type === 'income');
  const sum = (list: readonly Entry[]) => list.reduce((t, e) => t + e.totalCents, 0);
  const expensesCents = sum(expenses);

  const categories = new Map<string | null, { expensesCents: number; expenseCount: number }>();
  const paid = new Map<string, number>();
  const shares = new Map<string, number>();
  const names = new Map<string, string>();
  const currencies = new Map<string, { originalTotalCents: number; expensesCents: number; expenseCount: number }>();
  for (const e of expenses) {
    const category = e.category?.trim() ? e.category : null;
    const c = categories.get(category) ?? { expensesCents: 0, expenseCount: 0 };
    c.expensesCents += e.totalCents;
    c.expenseCount++;
    categories.set(category, c);

    paid.set(e.paidById, (paid.get(e.paidById) ?? 0) + e.totalCents);
    names.set(e.paidById, e.paidByName);
    for (const s of e.shares) {
      shares.set(s.memberId, (shares.get(s.memberId) ?? 0) + s.amountCents);
      names.set(s.memberId, s.memberName);
    }

    if (e.originalCurrency) {
      const o = currencies.get(e.originalCurrency) ?? { originalTotalCents: 0, expensesCents: 0, expenseCount: 0 };
      o.originalTotalCents += e.originalTotalCents ?? 0;
      o.expensesCents += e.totalCents;
      o.expenseCount++;
      currencies.set(e.originalCurrency, o);
    }
  }

  const months = new Map<string, MonthStat>();
  for (const e of [...expenses, ...income]) {
    const key = e.date.slice(0, 7);
    const m = months.get(key) ?? { month: key, expensesCents: 0, expenseCount: 0, incomeCents: 0, incomeCount: 0 };
    if (e.type === 'expense') {
      m.expensesCents += e.totalCents;
      m.expenseCount++;
    } else {
      m.incomeCents += e.totalCents;
      m.incomeCount++;
    }
    months.set(key, m);
  }

  // La più grande; a parità la più recente, poi l'id.
  const largest = [...expenses].sort((a, b) => b.totalCents - a.totalCents || ordinal(b.date, a.date) || ordinal(a.id, b.id))[0];
  const known = new Map(members.map((m) => [m.id, m]));

  return {
    currency,
    from: period.from,
    to: period.to,
    expensesCents,
    expenseCount: expenses.length,
    incomeCents: sum(income),
    incomeCount: income.length,
    transferCount: inPeriod.length - expenses.length - income.length,
    entryCount: inPeriod.length,
    averageExpenseCents: averageCents(expensesCents, expenses.length),
    largestExpense: largest
      ? {
          id: largest.id,
          date: largest.date,
          description: largest.description,
          category: largest.category ?? null,
          paidByName: largest.paidByName,
          totalCents: largest.totalCents,
        }
      : null,
    categories: [...categories]
      .map(([category, c]) => ({ category, ...c }))
      .sort(
        (a, b) =>
          b.expensesCents - a.expensesCents ||
          Number(a.category === null) - Number(b.category === null) ||
          ordinal(a.category ?? '', b.category ?? ''),
      ),
    months: [...months.values()].sort((a, b) => ordinal(a.month, b.month)),
    members: [...new Set([...paid.keys(), ...shares.keys()])]
      .map((id) => ({
        memberId: id,
        memberName: known.get(id)?.name ?? names.get(id) ?? '',
        isArchived: known.get(id)?.isArchived ?? false,
        paidCents: paid.get(id) ?? 0,
        shareCents: shares.get(id) ?? 0,
      }))
      .sort((a, b) => ordinal(a.memberName.toUpperCase(), b.memberName.toUpperCase()) || ordinal(a.memberId, b.memberId)),
    originalCurrencies: [...currencies]
      .map(([c, o]) => ({ currency: c, ...o }))
      .sort((a, b) => b.expensesCents - a.expensesCents || ordinal(a.currency, b.currency)),
  };
}
