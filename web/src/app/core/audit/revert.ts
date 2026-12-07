import type { AuditEvent, Schemas } from '../http/api';
import { type EventView, describeEvent } from './audit';
import { formatDateTime, plural } from '../domain/format';
import type { ConfirmRequest } from '../ui/ui';

// Annullamento delle modifiche dallo storico: quali eventi si possono annullare, come descrivere gli eventi
// "reverted" e come raccontare l'esito. Solo testo semplice, come audit.ts.

export type RevertResult = Schemas['RevertResultDto'];

type Snapshot = Record<string, unknown>;

function obj(v: unknown): Snapshot | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Snapshot) : null;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : 0;
}

/**
 * L'evento si può annullare (stesse regole del server: se sbaglia per difetto il pulsante manca, se sbaglia
 * per eccesso il server risponde 409 con il motivo).
 * - movimenti: tutti gli eventi;
 * - membri: aggiunta, modifica, eliminazione e i loro annullamenti (non gli eventi delle chiavi);
 * - import: solo quelli con `batchId` (gli import vecchi non registrano che cosa hanno creato);
 * - gruppo: solo dall'amministrazione, modifiche di nome, valuta e archiviazione.
 */
export function isRevertable(ev: AuditEvent, admin = false): boolean {
  switch (ev.entityType) {
    case 'entry':
      return ev.entityId != null;
    case 'member':
      return ev.entityId != null && ['created', 'updated', 'deleted', 'reverted'].includes(ev.action);
    case 'import':
      return ev.action === 'imported' && ev.batchId != null;
    case 'group':
      return admin && (ev.action === 'updated' || ev.action === 'reverted') && obj(ev.before) !== null && obj(ev.after) !== null;
    default:
      return false;
  }
}

/** Testo della conferma: dice che cosa succede davvero annullando quell'evento. */
export function revertPrompt(ev: AuditEvent): ConfirmRequest {
  const before = obj(ev.before);
  const after = obj(ev.after);
  const when = formatDateTime(ev.createdAt);
  switch (ev.entityType) {
    case 'entry': {
      const name = String((after ?? before ?? {})['description'] ?? '');
      if (!before)
        return {
          title: `Annullare l'aggiunta di «${name}»?`,
          message: 'Il movimento verrà eliminato e non conterà più nei saldi. Potrai ripristinarlo.',
          confirmLabel: 'Elimina il movimento',
          danger: true,
        };
      return {
        title: `Riportare «${name}» a com'era prima?`,
        message: `Il movimento tornerà com'era prima della modifica del ${when}, anche se è stato cambiato ancora dopo. Lo storico resta: l'annullamento è una modifica nuova, che si può annullare a sua volta.`,
        confirmLabel: "Torna a com'era prima",
      };
    }
    case 'member': {
      const name = String((before ?? after ?? {})['name'] ?? '');
      if (!before)
        return {
          title: `Annullare l'aggiunta di «${name}»?`,
          message: 'Il membro verrà eliminato. Si può fare solo se non ha movimenti.',
          confirmLabel: 'Elimina il membro',
          danger: true,
        };
      if (!after)
        return {
          title: `Riportare «${name}» nel gruppo?`,
          message: "Il membro eliminato verrà ricreato com'era.",
          confirmLabel: 'Ricrea il membro',
        };
      return {
        title: `Riportare «${name}» a com'era prima?`,
        message: `Nome e archiviazione torneranno com'erano prima della modifica del ${when}.`,
        confirmLabel: "Torna a com'era prima",
      };
    }
    case 'import':
      return {
        title: `Annullare l'importazione del ${when}?`,
        message:
          'Verranno eliminati i movimenti di questa importazione che nessuno ha modificato dopo (potrai ripristinarli uno per uno). I membri creati dall\'importazione che restano senza movimenti verranno eliminati o archiviati.',
        confirmLabel: "Annulla l'importazione",
        danger: true,
      };
    default:
      return {
        title: 'Annullare questa modifica del gruppo?',
        message: `Nome, valuta e archiviazione del gruppo torneranno com'erano prima della modifica del ${when}.`,
        confirmLabel: 'Annulla la modifica',
      };
  }
}

/** Parti del riepilogo di un annullamento (vuoto se non è cambiato nulla). */
export function revertCounts(r: RevertResult): string[] {
  const parts: string[] = [];
  if (r.entriesRestored) parts.push(plural(r.entriesRestored, 'movimento riportato a prima', 'movimenti riportati a prima'));
  if (r.entriesDeleted) parts.push(plural(r.entriesDeleted, 'movimento eliminato', 'movimenti eliminati'));
  if (r.membersRestored) parts.push(plural(r.membersRestored, 'membro riportato a prima', 'membri riportati a prima'));
  if (r.membersDeleted) parts.push(plural(r.membersDeleted, 'membro eliminato', 'membri eliminati'));
  if (r.membersArchived) parts.push(plural(r.membersArchived, 'membro archiviato', 'membri archiviati'));
  if (r.groupRestored) parts.push('gruppo riportato a prima');
  return parts;
}

/** Riepilogo in una riga, per il messaggio dopo l'annullamento. */
export function revertSummary(r: RevertResult): string {
  const parts = revertCounts(r);
  const done = parts.length ? `Annullato: ${parts.join(', ')}.` : 'Non è cambiato nulla.';
  return r.skipped.length ? `${done} ${plural(r.skipped.length, 'elemento saltato', 'elementi saltati')}.` : done;
}

const ENTRY_NOUN: Record<string, string> = { expense: 'la spesa', transfer: 'il rimborso', income: "l'entrata" };

/**
 * Come describeEvent, ma con una descrizione propria per gli eventi "reverted" (che altrimenti sembrerebbero
 * modifiche qualsiasi): dice che è un annullamento e che cosa ha fatto.
 */
export function describeHistoryEvent(ev: AuditEvent, currency: string): EventView {
  const view = describeEvent(ev, currency);
  if (ev.action !== 'reverted') return view;
  const before = obj(ev.before);
  const after = obj(ev.after);
  switch (ev.entityType) {
    case 'entry': {
      const noun = ENTRY_NOUN[String((after ?? before ?? {})['type'] ?? '')] ?? 'il movimento';
      const wasDeleted = before?.['deletedAt'] != null;
      const isDeleted = after?.['deletedAt'] != null;
      if (isDeleted && !wasDeleted) return { ...view, icon: 'trash', summary: `ha annullato una modifica: eliminato ${noun}` };
      if (wasDeleted && !isDeleted) return { ...view, icon: 'restore', summary: `ha annullato una modifica: ripristinato ${noun}` };
      return { ...view, icon: 'restore', summary: `ha riportato a com'era prima ${noun}` };
    }
    case 'member':
      if (!after) return { ...view, icon: 'trash', summary: "ha annullato l'aggiunta del membro" };
      if (!before) return { ...view, icon: 'restore', summary: 'ha riportato nel gruppo il membro' };
      return { ...view, icon: 'restore', summary: "ha riportato a com'era prima il membro" };
    case 'import': {
      const s = after ?? {};
      const details = [plural(num(s['entriesDeleted']), 'movimento eliminato', 'movimenti eliminati')];
      if (num(s['entriesSkipped'])) details.push(plural(num(s['entriesSkipped']), 'movimento saltato', 'movimenti saltati'));
      if (num(s['membersDeleted'])) details.push(plural(num(s['membersDeleted']), 'membro eliminato', 'membri eliminati'));
      if (num(s['membersArchived'])) details.push(plural(num(s['membersArchived']), 'membro archiviato', 'membri archiviati'));
      return { ...view, icon: 'restore', summary: "ha annullato un'importazione", subject: '', details };
    }
    case 'group': {
      const at = after?.['revertTo'];
      if (typeof at !== 'string') return { ...view, icon: 'restore', summary: 'ha annullato una modifica del gruppo' };
      const s = after ?? {};
      const details = revertCounts({
        dryRun: false,
        entriesRestored: num(s['entriesRestored']),
        entriesDeleted: num(s['entriesDeleted']),
        membersRestored: num(s['membersRestored']),
        membersDeleted: num(s['membersDeleted']),
        membersArchived: num(s['membersArchived']),
        groupRestored: false,
        skipped: [],
        eventIds: [],
      });
      return { ...view, icon: 'restore', summary: `ha riportato il gruppo al ${formatDateTime(at)}`, subject: '', changes: [], details };
    }
    default:
      return view;
  }
}
