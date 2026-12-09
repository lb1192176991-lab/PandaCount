import type { AuditEvent } from '../http/api';

// «Novità dall'ultima visita»: quali eventi dello storico non sono ancora stati visti su questo dispositivo.
// Funzioni pure sugli eventi di /api/audit (dal più recente); lo stato (il segno dell'ultimo evento visto) lo
// tiene il servizio News (news.ts).

/** Ultimo evento visto: id e data dell'evento (dal server, non dell'orologio del dispositivo). */
export interface SeenMarker {
  id: number;
  at: string;
}

/**
 * Margine sulla data del segno. Gli id crescono nell'ordine in cui il server scrive gli eventi, ma un gruppo
 * ripristinato da un backup con gli stessi id ha lo storico reinserito con id nuovi (più alti) e le date
 * originali: quegli eventi non sono novità. Il margine tiene conto di due scritture contemporanee, in cui l'id
 * più alto può avere una data di poco precedente.
 */
const SAME_TIME_MS = 60_000;

/** Segno che indica l'evento come ultimo visto. */
export function markerOf(ev: Pick<AuditEvent, 'id' | 'createdAt'>): SeenMarker {
  return { id: ev.id, at: ev.createdAt };
}

/** L'evento è arrivato dopo il segno. */
export function isAfter(ev: Pick<AuditEvent, 'id' | 'createdAt'>, marker: SeenMarker): boolean {
  if (ev.id <= marker.id) return false;
  const at = Date.parse(marker.at);
  const time = Date.parse(ev.createdAt);
  return Number.isNaN(at) || Number.isNaN(time) || time > at - SAME_TIME_MS;
}

/**
 * Eventi non ancora visti fatti da altri: dopo il segno e con un autore diverso dal membro scelto in "Chi sei?"
 * (`selfId`; con null, cioè "Sto solo guardando", contano tutti). Restano fuori anche gli eventi altrui che il
 * membro ha già annullato: se li ha annullati li ha visti. Senza segno (prima visita) non c'è niente di nuovo.
 */
export function unseenEvents(events: readonly AuditEvent[], marker: SeenMarker | null, selfId: string | null): AuditEvent[] {
  if (!marker) return [];
  const self = selfId?.toLowerCase() ?? null;
  const mine = (ev: AuditEvent) => self !== null && ev.actorMemberId?.toLowerCase() === self;
  const revertedByMe = new Set<number>();
  for (const ev of events) if (ev.revertsEventId != null && mine(ev)) revertedByMe.add(ev.revertsEventId);
  return events.filter((ev) => isAfter(ev, marker) && !mine(ev) && !revertedByMe.has(ev.id));
}

/**
 * Quante novità: una per operazione. Gli eventi con lo stesso `batchId` (un'importazione, il suo annullamento)
 * contano una volta sola, come nella pagina Attività che li raccoglie in una riga; i movimenti importati senza
 * `batchId` (versioni precedenti) li conta già il riepilogo dell'importazione.
 */
export function countNews(unseen: readonly AuditEvent[]): number {
  const ops = new Set<string>();
  for (const ev of unseen) {
    if (ev.batchId) ops.add(`b:${ev.batchId}`);
    else if (!(ev.entityType === 'entry' && ev.action === 'imported')) ops.add(`e:${ev.id}`);
  }
  return ops.size;
}

/** Autori delle novità, senza ripetizioni, dal più recente. */
export function newsActors(unseen: readonly AuditEvent[]): string[] {
  return [...new Set(unseen.map((ev) => ev.actor))];
}

/**
 * Il conteggio può essere per difetto: sul dispositivo ci sono solo le ultime attività (500) e il segno è più
 * vecchio della più vecchia salvata, quindi in mezzo potrebbero essercene altre. Se la più vecchia salvata è la
 * creazione del gruppo, invece, lo storico è tutto lì.
 */
export function isPartial(events: readonly AuditEvent[], marker: SeenMarker | null): boolean {
  const oldest = events[events.length - 1];
  if (!marker || !oldest) return false;
  return oldest.id > marker.id + 1 && !(oldest.entityType === 'group' && oldest.action === 'created');
}

export type EntryNewsKind = 'new' | 'changed';

export interface EntryNews {
  /** `new`: aggiunto (o importato) dall'ultima visita; `changed`: modificato, eliminato, ripristinato, annullato. */
  kind: EntryNewsKind;
  /** Il movimento riguarda il membro scelto: paga lui o ha una quota, prima o dopo le modifiche. */
  mine: boolean;
  /** Chi ha fatto le modifiche, dal più recente. */
  actors: string[];
}

type Snapshot = Record<string, unknown>;

function obj(v: unknown): Snapshot | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Snapshot) : null;
}

/** Lo snapshot di un movimento (com'era prima o dopo l'evento) riguarda il membro. */
function involves(snapshot: unknown, self: string): boolean {
  const s = obj(snapshot);
  if (!s) return false;
  if (typeof s['paidById'] === 'string' && s['paidById'].toLowerCase() === self) return true;
  const shares = Array.isArray(s['shares']) ? s['shares'] : [];
  return shares.some((share) => {
    const id = obj(share)?.['memberId'];
    return typeof id === 'string' && id.toLowerCase() === self;
  });
}

/** Movimenti toccati dalle novità, per id: per segnarli nell'elenco con «nuovo» o «modificato». */
export function entryNews(unseen: readonly AuditEvent[], selfId: string | null): Map<string, EntryNews> {
  const self = selfId?.toLowerCase() ?? null;
  const news = new Map<string, EntryNews>();
  for (const ev of unseen) {
    if (ev.entityType !== 'entry' || !ev.entityId) continue;
    const id = ev.entityId.toLowerCase();
    const item = news.get(id) ?? { kind: 'changed', mine: false, actors: [] };
    if (ev.action === 'created' || ev.action === 'imported') item.kind = 'new';
    if (self !== null && (involves(ev.before, self) || involves(ev.after, self))) item.mine = true;
    if (!item.actors.includes(ev.actor)) item.actors.push(ev.actor);
    news.set(id, item);
  }
  return news;
}
