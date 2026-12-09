import type { AuditEvent } from '../http/api';
import { entryTypeLabel, formatDay, plural } from '../domain/format';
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

/** "sì"/"no" per i campi booleani (archiviato). */
function yesNo(v: boolean): string {
  return v ? $localize`:@@audit.value.yes:sì` : $localize`:@@audit.value.no:no`;
}

// Funzioni e non costanti: le etichette sono tradotte con $localize, che non si può valutare a livello di modulo.

/** `snapshot` è il movimento intero: serve ai campi che dipendono da un altro (l'importo originale dalla sua valuta). */
function entryFields(): { key: string; label: string; format: (v: unknown, currency: string, snapshot: Snapshot) => string }[] {
  return [
    { key: 'description', label: $localize`:@@audit.field.description:Descrizione`, format: (v) => str(v) },
    { key: 'type', label: $localize`:@@audit.field.type:Tipo`, format: (v) => entryTypeLabel(str(v)) },
    { key: 'date', label: $localize`:@@audit.field.date:Data`, format: (v) => formatDay(str(v)) },
    { key: 'totalCents', label: $localize`:@@audit.field.total:Totale`, format: (v, c) => (num(v) === null ? '' : formatCents(num(v)!, c)) },
    // Valuta estera: gli snapshot più vecchi non hanno questi campi (valgono come "nessuna valuta estera").
    { key: 'originalCurrency', label: $localize`:@@audit.field.originalCurrency:Valuta originale`, format: (v) => str(v) || '—' },
    {
      key: 'originalTotalCents',
      label: $localize`:@@audit.field.originalTotal:Importo originale`,
      format: (v, _c, s) => (num(v) === null || !str(s['originalCurrency']) ? '—' : formatCents(num(v)!, str(s['originalCurrency']))),
    },
    { key: 'exchangeRate', label: $localize`:@@audit.field.exchangeRate:Cambio`, format: (v) => rateText(v) || '—' },
    { key: 'paidByName', label: $localize`:@@audit.field.paidBy:Pagato da`, format: (v) => str(v) },
    { key: 'category', label: $localize`:@@audit.field.category:Categoria`, format: (v) => str(v) || '—' },
    { key: 'shares', label: $localize`:@@audit.field.shares:Quote`, format: (v, c) => sharesText(v, c) },
  ];
}

/** Un campo dei dati di pagamento (snapshot `payment`, assente negli eventi più vecchi: vale come "nessun dato"). */
function paymentField(field: 'iban' | 'paypalMe' | 'note'): (v: unknown) => string {
  return (v) => str(obj(v)?.[field]) || '—';
}

function memberFields(): { key: string; label: string; format: (v: unknown) => string }[] {
  return [
    { key: 'name', label: $localize`:@@audit.field.name:Nome`, format: (v) => str(v) },
    { key: 'isArchived', label: $localize`:@@audit.field.archived:Archiviato`, format: (v) => yesNo(v === true) },
    { key: 'payment', label: $localize`:@@audit.field.iban:IBAN`, format: paymentField('iban') },
    { key: 'payment', label: $localize`:@@audit.field.paypalMe:PayPal.me`, format: paymentField('paypalMe') },
    { key: 'payment', label: $localize`:@@audit.field.paymentNote:Nota per i pagamenti`, format: paymentField('note') },
  ];
}

/** Il movimento con l'articolo ("la spesa", "il rimborso", "l'entrata"), per le frasi dello storico. */
export function entryNoun(type: string): string {
  switch (type) {
    case 'expense':
      return $localize`:@@audit.noun.expense:la spesa`;
    case 'transfer':
      return $localize`:@@audit.noun.transfer:il rimborso`;
    case 'income':
      return $localize`:@@audit.noun.income:l'entrata`;
    default:
      return $localize`:@@audit.noun.entry:il movimento`;
  }
}

/** Campi cambiati tra due snapshot di un movimento. */
export function entryChanges(before: unknown, after: unknown, currency: string): FieldChange[] {
  const b = obj(before);
  const a = obj(after);
  if (!b || !a) return [];
  const changes: FieldChange[] = [];
  for (const f of entryFields()) {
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
  return memberFields()
    .map((f) => ({ label: f.label, before: f.format(b[f.key]), after: f.format(a[f.key]) }))
    .filter((c) => c.before !== c.after);
}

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
      const noun = entryNoun(str(snap['type']));
      const total = num(snap['totalCents']);
      base.subject = str(snap['description']);
      base.entryId = ev.entityId ?? null;
      if (total !== null) base.details.push(formatCents(total, currency));
      switch (ev.action) {
        case 'created':
          return { ...base, icon: 'plus', summary: $localize`:@@audit.entry.created:ha aggiunto ${noun}:entry:` };
        case 'imported':
          return { ...base, icon: 'upload', summary: $localize`:@@audit.entry.imported:ha importato ${noun}:entry:` };
        case 'deleted':
          return { ...base, icon: 'trash', summary: $localize`:@@audit.entry.deleted:ha eliminato ${noun}:entry:` };
        case 'restored':
          return { ...base, icon: 'restore', summary: $localize`:@@audit.entry.restored:ha ripristinato ${noun}:entry:` };
        default:
          return {
            ...base,
            icon: 'edit',
            summary: $localize`:@@audit.entry.updated:ha modificato ${noun}:entry:`,
            details: [],
            changes: entryChanges(before, after, currency),
          };
      }
    }
    case 'member': {
      base.subject = str(snap['name']);
      base.icon = 'user';
      if (ev.action === 'created') return { ...base, summary: $localize`:@@audit.member.created:ha aggiunto il membro` };
      if (ev.action === 'deleted') return { ...base, icon: 'trash', summary: $localize`:@@audit.member.deleted:ha eliminato il membro` };
      if (ev.action === 'memberKeyAdded') {
        const device = str(after?.['device']);
        const details = device ? [$localize`:@@audit.member.device:Dispositivo: ${device}:device:`] : [];
        if (after?.['viaLink'] === true) details.push($localize`:@@audit.member.viaLink:dal link personale`);
        return (num(after?.['devices']) ?? 1) <= 1
          ? { ...base, icon: 'lock', summary: $localize`:@@audit.member.keyAddedFirst:ha protetto il nome`, details }
          : { ...base, icon: 'lock', summary: $localize`:@@audit.member.keyAdded:ha aggiunto un dispositivo al nome protetto`, details };
      }
      if (ev.action === 'memberKeyRemoved') {
        const device = str(before?.['device']);
        const details = device ? [$localize`:@@audit.member.device:Dispositivo: ${device}:device:`] : [];
        return (num(after?.['devices']) ?? 0) === 0
          ? { ...base, icon: 'lock', summary: $localize`:@@audit.member.keyRemovedLast:ha tolto la protezione dal nome`, details }
          : { ...base, icon: 'trash', summary: $localize`:@@audit.member.keyRemoved:ha rimosso un dispositivo dal nome protetto`, details };
      }
      if (ev.action === 'memberKeysReset') {
        const count = num(before?.['devices']);
        return {
          ...base,
          icon: 'lock',
          summary: $localize`:@@audit.member.keysReset:ha azzerato la protezione del nome`,
          details:
            count === null
              ? []
              : [
                  plural(
                    count,
                    $localize`:@@audit.member.devicesRemoved.one:${count}:count: dispositivo rimosso`,
                    $localize`:@@audit.member.devicesRemoved.other:${count}:count: dispositivi rimossi`,
                  ),
                ],
        };
      }
      return { ...base, summary: $localize`:@@audit.member.updated:ha modificato il membro`, changes: memberChanges(before, after) };
    }
    case 'import': {
      const s = after ?? {};
      const newMembers = Array.isArray(s['newMembers']) ? s['newMembers'].map(str) : [];
      const imported = num(s['imported']) ?? 0;
      const duplicates = num(s['duplicates']) ?? 0;
      const details = [
        plural(
          imported,
          $localize`:@@audit.import.imported.one:${imported}:count: movimento importato`,
          $localize`:@@audit.import.imported.other:${imported}:count: movimenti importati`,
        ),
        plural(
          duplicates,
          $localize`:@@audit.import.duplicates.one:${duplicates}:count: duplicato saltato`,
          $localize`:@@audit.import.duplicates.other:${duplicates}:count: duplicati saltati`,
        ),
      ];
      if (newMembers.length) details.push($localize`:@@audit.import.newMembers:Membri nuovi: ${newMembers.join(', ')}:names:`);
      return { ...base, icon: 'upload', summary: $localize`:@@audit.import.summary:ha importato da Tricount`, details };
    }
    case 'group': {
      base.subject = str(snap['name']);
      if (ev.action === 'tokenRotated') return { ...base, icon: 'link', summary: $localize`:@@audit.group.tokenRotated:ha rigenerato il link del gruppo` };
      if (ev.action === 'created') return { ...base, icon: 'plus', summary: $localize`:@@audit.group.created:ha creato il gruppo` };
      if (ev.action === 'restored')
        return { ...base, icon: 'restore', summary: $localize`:@@audit.group.restored:ha ripristinato da un backup il gruppo` };
      const changes: FieldChange[] = [];
      if (before && after) {
        if (str(before['name']) !== str(after['name']))
          changes.push({ label: $localize`:@@audit.field.name:Nome`, before: str(before['name']), after: str(after['name']) });
        const ba = before['isArchived'] === true;
        const aa = after['isArchived'] === true;
        if (ba !== aa) changes.push({ label: $localize`:@@audit.field.archived:Archiviato`, before: yesNo(ba), after: yesNo(aa) });
      }
      return { ...base, summary: $localize`:@@audit.group.updated:ha modificato il gruppo`, changes };
    }
    default:
      return { ...base, summary: `${ev.action} ${ev.entityType}` };
  }
}
