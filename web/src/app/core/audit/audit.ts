import type { AuditEvent } from '../http/api';
import { ENTRY_TYPE_LABEL, formatDay, plural } from '../domain/format';
import { rateFromApi, rateToInput } from '../domain/currency';
import { formatCents } from '../domain/money';
import { compareOrdinal } from '../domain/split';

// Descrizione leggibile degli eventi dello storico e confronto prima/dopo. Tutto è testo semplice:
// i valori finiscono nel template con l'interpolazione di Angular, mai come HTML.

export interface FieldChange {
  label: string;
  before: string;
  after: string;
}

export interface EventView {
  id: number;
  createdAt: string;
  actor: string;
  /** L'attore è un membro con il nome protetto e la modifica è arrivata con la chiave di un suo dispositivo. */
  verified: boolean;
  icon: 'plus' | 'edit' | 'trash' | 'restore' | 'upload' | 'link' | 'user' | 'lock';
  /** Verbo e oggetto ("ha modificato la spesa"). */
  summary: string;
  /** Nome dell'oggetto (descrizione del movimento, nome del membro...). */
  subject: string;
  /** Movimento a cui portare con il link, se esiste. */
  entryId: string | null;
  changes: FieldChange[];
  /** Righe di dettaglio (es. riepilogo dell'import). */
  details: string[];
}

type Snapshot = Record<string, unknown>;

function obj(v: unknown): Snapshot | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Snapshot) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

function sharesText(v: unknown, currency: string): string {
  if (!Array.isArray(v)) return '';
  return v
    .map(obj)
    .filter((s): s is Snapshot => s !== null)
    .sort((a, b) => compareOrdinal(str(a['memberName']), str(b['memberName'])))
    .map((s) => `${str(s['memberName'])} ${formatCents(num(s['amountCents']) ?? 0, currency)}`)
    .join(', ');
}

/** Cambio di uno snapshot (numero JSON) come testo ("0,9225"); vuoto se il movimento non è in valuta estera. */
function rateText(v: unknown): string {
  const rate = typeof v === 'number' ? rateFromApi(v) : null;
  return rate ? rateToInput(rate) : '';
}

/** `snapshot` è il movimento intero: serve ai campi che dipendono da un altro (l'importo originale dalla sua valuta). */
const ENTRY_FIELDS: { key: string; label: string; format: (v: unknown, currency: string, snapshot: Snapshot) => string }[] = [
  { key: 'description', label: 'Descrizione', format: (v) => str(v) },
  { key: 'type', label: 'Tipo', format: (v) => ENTRY_TYPE_LABEL[str(v)] ?? str(v) },
  { key: 'date', label: 'Data', format: (v) => formatDay(str(v)) },
  { key: 'totalCents', label: 'Totale', format: (v, c) => (num(v) === null ? '' : formatCents(num(v)!, c)) },
  // Valuta estera: gli snapshot più vecchi non hanno questi campi (valgono come "nessuna valuta estera").
  { key: 'originalCurrency', label: 'Valuta originale', format: (v) => str(v) || '—' },
  {
    key: 'originalTotalCents',
    label: 'Importo originale',
    format: (v, _c, s) => (num(v) === null || !str(s['originalCurrency']) ? '—' : formatCents(num(v)!, str(s['originalCurrency']))),
  },
  { key: 'exchangeRate', label: 'Cambio', format: (v) => rateText(v) || '—' },
  { key: 'paidByName', label: 'Pagato da', format: (v) => str(v) },
  { key: 'category', label: 'Categoria', format: (v) => str(v) || '—' },
  { key: 'shares', label: 'Quote', format: (v, c) => sharesText(v, c) },
];

const MEMBER_FIELDS: { key: string; label: string; format: (v: unknown) => string }[] = [
  { key: 'name', label: 'Nome', format: (v) => str(v) },
  { key: 'isArchived', label: 'Archiviato', format: (v) => (v === true ? 'sì' : 'no') },
];

/** Campi cambiati tra due snapshot di un movimento. */
export function entryChanges(before: unknown, after: unknown, currency: string): FieldChange[] {
  const b = obj(before);
  const a = obj(after);
  if (!b || !a) return [];
  const changes: FieldChange[] = [];
  for (const f of ENTRY_FIELDS) {
    const bv = f.format(b[f.key], currency, b);
    const av = f.format(a[f.key], currency, a);
    if (bv !== av) changes.push({ label: f.label, before: bv, after: av });
  }
  return changes;
}

function memberChanges(before: unknown, after: unknown): FieldChange[] {
  const b = obj(before);
  const a = obj(after);
  if (!b || !a) return [];
  return MEMBER_FIELDS.map((f) => ({ label: f.label, before: f.format(b[f.key]), after: f.format(a[f.key]) })).filter(
    (c) => c.before !== c.after,
  );
}

const ENTRY_NOUN: Record<string, string> = { expense: 'la spesa', transfer: 'il rimborso', income: "l'entrata" };

export function describeEvent(ev: AuditEvent, currency: string): EventView {
  const before = obj(ev.before);
  const after = obj(ev.after);
  const snap = after ?? before ?? {};
  const base: EventView = {
    id: ev.id,
    createdAt: ev.createdAt,
    actor: ev.actor,
    verified: ev.actorVerified === true,
    icon: 'edit',
    summary: '',
    subject: '',
    entryId: null,
    changes: [],
    details: [],
  };

  switch (ev.entityType) {
    case 'entry': {
      const noun = ENTRY_NOUN[str(snap['type'])] ?? 'il movimento';
      const total = num(snap['totalCents']);
      base.subject = str(snap['description']);
      base.entryId = ev.entityId ?? null;
      if (total !== null) base.details.push(formatCents(total, currency));
      switch (ev.action) {
        case 'created':
          return { ...base, icon: 'plus', summary: `ha aggiunto ${noun}` };
        case 'imported':
          return { ...base, icon: 'upload', summary: `ha importato ${noun}` };
        case 'deleted':
          return { ...base, icon: 'trash', summary: `ha eliminato ${noun}` };
        case 'restored':
          return { ...base, icon: 'restore', summary: `ha ripristinato ${noun}` };
        default:
          return { ...base, icon: 'edit', summary: `ha modificato ${noun}`, details: [], changes: entryChanges(before, after, currency) };
      }
    }
    case 'member': {
      base.subject = str(snap['name']);
      base.icon = 'user';
      if (ev.action === 'created') return { ...base, summary: 'ha aggiunto il membro' };
      if (ev.action === 'deleted') return { ...base, icon: 'trash', summary: 'ha eliminato il membro' };
      if (ev.action === 'memberKeyAdded') {
        const device = str(after?.['device']);
        const details = device ? [`Dispositivo: ${device}`] : [];
        if (after?.['viaLink'] === true) details.push('dal link personale');
        return (num(after?.['devices']) ?? 1) <= 1
          ? { ...base, icon: 'lock', summary: 'ha protetto il nome', details }
          : { ...base, icon: 'lock', summary: 'ha aggiunto un dispositivo al nome protetto', details };
      }
      if (ev.action === 'memberKeyRemoved') {
        const device = str(before?.['device']);
        const details = device ? [`Dispositivo: ${device}`] : [];
        return (num(after?.['devices']) ?? 0) === 0
          ? { ...base, icon: 'lock', summary: 'ha tolto la protezione dal nome', details }
          : { ...base, icon: 'trash', summary: 'ha rimosso un dispositivo dal nome protetto', details };
      }
      if (ev.action === 'memberKeysReset') {
        const count = num(before?.['devices']);
        return {
          ...base,
          icon: 'lock',
          summary: 'ha azzerato la protezione del nome',
          details: count === null ? [] : [plural(count, 'dispositivo rimosso', 'dispositivi rimossi')],
        };
      }
      return { ...base, summary: 'ha modificato il membro', changes: memberChanges(before, after) };
    }
    case 'import': {
      const s = after ?? {};
      const newMembers = Array.isArray(s['newMembers']) ? s['newMembers'].map(str) : [];
      const details = [
        plural(num(s['imported']) ?? 0, 'movimento importato', 'movimenti importati'),
        plural(num(s['duplicates']) ?? 0, 'duplicato saltato', 'duplicati saltati'),
      ];
      if (newMembers.length) details.push(`Membri nuovi: ${newMembers.join(', ')}`);
      return { ...base, icon: 'upload', summary: 'ha importato da Tricount', details };
    }
    case 'group': {
      base.subject = str(snap['name']);
      if (ev.action === 'tokenRotated') return { ...base, icon: 'link', summary: 'ha rigenerato il link del gruppo' };
      if (ev.action === 'created') return { ...base, icon: 'plus', summary: 'ha creato il gruppo' };
      if (ev.action === 'restored') return { ...base, icon: 'restore', summary: 'ha ripristinato da un backup il gruppo' };
      const changes: FieldChange[] = [];
      if (before && after) {
        if (str(before['name']) !== str(after['name'])) changes.push({ label: 'Nome', before: str(before['name']), after: str(after['name']) });
        const ba = before['isArchived'] === true;
        const aa = after['isArchived'] === true;
        if (ba !== aa) changes.push({ label: 'Archiviato', before: ba ? 'sì' : 'no', after: aa ? 'sì' : 'no' });
      }
      return { ...base, summary: 'ha modificato il gruppo', changes };
    }
    default:
      return { ...base, summary: `${ev.action} ${ev.entityType}` };
  }
}
