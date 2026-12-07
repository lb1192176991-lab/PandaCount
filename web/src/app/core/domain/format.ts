// Date in formato it-IT e testi comuni. Le date dei movimenti sono "AAAA-MM-GG" senza fuso: si formattano in UTC
// così il giorno non cambia mai con il fuso del dispositivo.

const dayFmt = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayLongFmt = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayShortFmt = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const monthFmt = new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateTimeFmt = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function parseDay(date: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

export function formatDay(date: string): string {
  const d = parseDay(date);
  return d ? dayFmt.format(d) : date;
}

export function formatDayLong(date: string): string {
  const d = parseDay(date);
  return d ? dayLongFmt.format(d) : date;
}

export function formatDayShort(date: string): string {
  const d = parseDay(date);
  return d ? dayShortFmt.format(d) : date;
}

/** "2026-12" → "dicembre 2026". */
export function formatMonth(month: string): string {
  const d = parseDay(`${month}-01`);
  if (!d) return month;
  const text = monthFmt.format(d);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateTimeFmt.format(d);
}

/** Oggi nel fuso del dispositivo, "AAAA-MM-GG". */
export function today(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Iniziali per l'avatar ("Maria Rossi" → "MR", "panda" → "PA"). */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = Array.from(parts[0]);
  if (parts.length === 1) return first.slice(0, 2).join('').toUpperCase();
  return (first[0] + (Array.from(parts[parts.length - 1])[0] ?? '')).toUpperCase();
}

/** Indice stabile 0..7 per il colore dell'avatar (variabili --avatar-N del tema). */
export function avatarIndex(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 8;
}

/**
 * Forma singolare o plurale di un conteggio: "1 movimento", "3 movimenti". Le due forme arrivano già
 * tradotte, ognuna un messaggio $localize con il numero dentro (placeholder count), es.
 * plural(n, $localize`:@@common.count.entries.one:${n}:count: movimento`, $localize`:@@common.count.entries.other:${n}:count: movimenti`).
 * Con lingue che hanno più forme plurali andrà esteso (Intl.PluralRules).
 */
export function plural(n: number, one: string, other: string): string {
  return n === 1 ? one : other;
}

/** Nome del tipo di movimento ("Spesa", "Rimborso", "Entrata"); il tipo stesso se sconosciuto. */
export function entryTypeLabel(type: string): string {
  switch (type) {
    case 'expense':
      return $localize`:@@domain.entryType.expense:Spesa`;
    case 'transfer':
      return $localize`:@@domain.entryType.transfer:Rimborso`;
    case 'income':
      return $localize`:@@domain.entryType.income:Entrata`;
    default:
      return type;
  }
}
