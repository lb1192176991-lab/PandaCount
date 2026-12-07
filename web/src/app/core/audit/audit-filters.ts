import type { AuditEvent } from '../http/api';

// Filtri dello storico delle attività: parametri di GET /api/audit e lo stesso filtro sulle attività salvate
// sul dispositivo (senza rete). L'elenco delle azioni serve anche allo storico dell'amministrazione.

/** Filtri della pagina Attività (gli stessi di GET /api/audit). Le date sono giorni locali "AAAA-MM-GG". */
export interface AuditFilters {
  entityType: '' | 'entry' | 'member' | 'import';
  action: '' | AuditEvent['action'];
  actorMemberId: string;
  from: string;
  to: string;
}

/** Inizio del giorno locale come istante ISO; con `nextDay` l'inizio del giorno dopo (il filtro "to" è escluso). */
export function dayBoundary(day: string, nextDay = false): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (nextDay ? 1 : 0));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Parametri di query per /api/audit a partire dai filtri della pagina. */
export function auditQuery(f: AuditFilters): {
  entityType?: AuditEvent['entityType'];
  action?: AuditEvent['action'];
  actorMemberId?: string;
  from?: string;
  to?: string;
} {
  return {
    entityType: f.entityType || undefined,
    action: f.action || undefined,
    actorMemberId: f.actorMemberId || undefined,
    from: dayBoundary(f.from),
    to: dayBoundary(f.to, true),
  };
}

/** Gli stessi filtri applicati sul dispositivo alle attività salvate (senza rete). */
export function filterAudit(events: AuditEvent[], f: AuditFilters): AuditEvent[] {
  const q = auditQuery(f);
  const from = q.from ? Date.parse(q.from) : null;
  const to = q.to ? Date.parse(q.to) : null;
  return events.filter((ev) => {
    if (q.entityType && ev.entityType !== q.entityType) return false;
    if (q.action && ev.action !== q.action) return false;
    if (q.actorMemberId && ev.actorMemberId !== q.actorMemberId) return false;
    const at = Date.parse(ev.createdAt);
    if (from !== null && at < from) return false;
    if (to !== null && at >= to) return false;
    return true;
  });
}

export const ACTION_FILTERS: { value: AuditFilters['action']; label: string }[] = [
  { value: '', label: 'Tutte' },
  { value: 'created', label: 'Aggiunte' },
  { value: 'updated', label: 'Modifiche' },
  { value: 'deleted', label: 'Eliminazioni' },
  { value: 'restored', label: 'Ripristini' },
  { value: 'imported', label: 'Importazioni' },
  { value: 'reverted', label: 'Annullamenti' },
];

/** Filtri per tipo della pagina Attività. */
export const ENTITY_FILTERS: { value: AuditFilters['entityType']; label: string }[] = [
  { value: '', label: 'Tutto' },
  { value: 'entry', label: 'Movimenti' },
  { value: 'member', label: 'Membri' },
  { value: 'import', label: 'Importazioni' },
];

/** Lo storico dell'amministrazione mostra anche le modifiche del gruppo. */
export const ADMIN_ENTITY_FILTERS: { value: '' | AuditEvent['entityType']; label: string }[] = [
  ...ENTITY_FILTERS,
  { value: 'group', label: 'Gruppo' },
];
