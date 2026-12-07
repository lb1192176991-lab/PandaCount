import type { AuditEvent, Schemas } from '../http/api';
import { type EventView, describeEvent, entryNoun } from './audit';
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
          title: $localize`:@@audit.revert.entryAdded.title:Annullare l'aggiunta di «${name}:name:»?`,
          message: $localize`:@@audit.revert.entryAdded.message:Il movimento verrà eliminato e non conterà più nei saldi. Potrai ripristinarlo.`,
          confirmLabel: $localize`:@@audit.revert.entryAdded.confirm:Elimina il movimento`,
          danger: true,
        };
      return {
        title: $localize`:@@audit.revert.entry.title:Riportare «${name}:name:» a com'era prima?`,
        message: $localize`:@@audit.revert.entry.message:Il movimento tornerà com'era prima della modifica del ${when}:when:, anche se è stato cambiato ancora dopo. Lo storico resta: l'annullamento è una modifica nuova, che si può annullare a sua volta.`,
        confirmLabel: $localize`:@@audit.revert.backToBefore:Torna a com'era prima`,
      };
    }
    case 'member': {
      const name = String((before ?? after ?? {})['name'] ?? '');
      if (!before)
        return {
          title: $localize`:@@audit.revert.memberAdded.title:Annullare l'aggiunta di «${name}:name:»?`,
          message: $localize`:@@audit.revert.memberAdded.message:Il membro verrà eliminato. Si può fare solo se non ha movimenti.`,
          confirmLabel: $localize`:@@audit.revert.memberAdded.confirm:Elimina il membro`,
          danger: true,
        };
      if (!after)
        return {
          title: $localize`:@@audit.revert.memberDeleted.title:Riportare «${name}:name:» nel gruppo?`,
          message: $localize`:@@audit.revert.memberDeleted.message:Il membro eliminato verrà ricreato com'era.`,
          confirmLabel: $localize`:@@audit.revert.memberDeleted.confirm:Ricrea il membro`,
        };
      return {
        title: $localize`:@@audit.revert.member.title:Riportare «${name}:name:» a com'era prima?`,
        message: $localize`:@@audit.revert.member.message:Nome e archiviazione torneranno com'erano prima della modifica del ${when}:when:.`,
        confirmLabel: $localize`:@@audit.revert.backToBefore:Torna a com'era prima`,
      };
    }
    case 'import':
      return {
        title: $localize`:@@audit.revert.import.title:Annullare l'importazione del ${when}:when:?`,
        message: $localize`:@@audit.revert.import.message:Verranno eliminati i movimenti di questa importazione che nessuno ha modificato dopo (potrai ripristinarli uno per uno). I membri creati dall'importazione che restano senza movimenti verranno eliminati o archiviati.`,
        confirmLabel: $localize`:@@audit.revert.import.confirm:Annulla l'importazione`,
        danger: true,
      };
    default:
      return {
        title: $localize`:@@audit.revert.group.title:Annullare questa modifica del gruppo?`,
        message: $localize`:@@audit.revert.group.message:Nome, valuta e archiviazione del gruppo torneranno com'erano prima della modifica del ${when}:when:.`,
        confirmLabel: $localize`:@@audit.revert.group.confirm:Annulla la modifica`,
      };
  }
}

function entriesDeletedText(n: number): string {
  return plural(
    n,
    $localize`:@@audit.revert.entriesDeleted.one:${n}:count: movimento eliminato`,
    $localize`:@@audit.revert.entriesDeleted.other:${n}:count: movimenti eliminati`,
  );
}

function membersDeletedText(n: number): string {
  return plural(
    n,
    $localize`:@@audit.revert.membersDeleted.one:${n}:count: membro eliminato`,
    $localize`:@@audit.revert.membersDeleted.other:${n}:count: membri eliminati`,
  );
}

function membersArchivedText(n: number): string {
  return plural(
    n,
    $localize`:@@audit.revert.membersArchived.one:${n}:count: membro archiviato`,
    $localize`:@@audit.revert.membersArchived.other:${n}:count: membri archiviati`,
  );
}

/** Parti del riepilogo di un annullamento (vuoto se non è cambiato nulla). */
export function revertCounts(r: RevertResult): string[] {
  const parts: string[] = [];
  const n = r.entriesRestored;
  if (n)
    parts.push(
      plural(
        n,
        $localize`:@@audit.revert.entriesRestored.one:${n}:count: movimento riportato a prima`,
        $localize`:@@audit.revert.entriesRestored.other:${n}:count: movimenti riportati a prima`,
      ),
    );
  if (r.entriesDeleted) parts.push(entriesDeletedText(r.entriesDeleted));
  const m = r.membersRestored;
  if (m)
    parts.push(
      plural(
        m,
        $localize`:@@audit.revert.membersRestored.one:${m}:count: membro riportato a prima`,
        $localize`:@@audit.revert.membersRestored.other:${m}:count: membri riportati a prima`,
      ),
    );
  if (r.membersDeleted) parts.push(membersDeletedText(r.membersDeleted));
  if (r.membersArchived) parts.push(membersArchivedText(r.membersArchived));
  if (r.groupRestored) parts.push($localize`:@@audit.revert.groupRestored:gruppo riportato a prima`);
  return parts;
}

/** Riepilogo in una riga, per il messaggio dopo l'annullamento. */
export function revertSummary(r: RevertResult): string {
  const parts = revertCounts(r);
  const done = parts.length
    ? $localize`:@@audit.revert.summary.done:Annullato: ${parts.join(', ')}:parts:.`
    : $localize`:@@audit.revert.summary.nothing:Non è cambiato nulla.`;
  const s = r.skipped.length;
  if (!s) return done;
  const skipped = plural(
    s,
    $localize`:@@audit.revert.summary.skipped.one:${s}:count: elemento saltato`,
    $localize`:@@audit.revert.summary.skipped.other:${s}:count: elementi saltati`,
  );
  return $localize`:@@audit.revert.summary.withSkipped:${done}:summary: ${skipped}:skipped:.`;
}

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
      const noun = entryNoun(String((after ?? before ?? {})['type'] ?? ''));
      const wasDeleted = before?.['deletedAt'] != null;
      const isDeleted = after?.['deletedAt'] != null;
      if (isDeleted && !wasDeleted)
        return { ...view, icon: 'trash', summary: $localize`:@@audit.reverted.entryDeleted:ha annullato una modifica: eliminato ${noun}:entry:` };
      if (wasDeleted && !isDeleted)
        return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.entryRestored:ha annullato una modifica: ripristinato ${noun}:entry:` };
      return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.entry:ha riportato a com'era prima ${noun}:entry:` };
    }
    case 'member':
      if (!after) return { ...view, icon: 'trash', summary: $localize`:@@audit.reverted.memberAdded:ha annullato l'aggiunta del membro` };
      if (!before) return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.memberDeleted:ha riportato nel gruppo il membro` };
      return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.member:ha riportato a com'era prima il membro` };
    case 'import': {
      const s = after ?? {};
      const details = [entriesDeletedText(num(s['entriesDeleted']))];
      const skipped = num(s['entriesSkipped']);
      if (skipped)
        details.push(
          plural(
            skipped,
            $localize`:@@audit.reverted.entriesSkipped.one:${skipped}:count: movimento saltato`,
            $localize`:@@audit.reverted.entriesSkipped.other:${skipped}:count: movimenti saltati`,
          ),
        );
      if (num(s['membersDeleted'])) details.push(membersDeletedText(num(s['membersDeleted'])));
      if (num(s['membersArchived'])) details.push(membersArchivedText(num(s['membersArchived'])));
      return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.import:ha annullato un'importazione`, subject: '', details };
    }
    case 'group': {
      const at = after?.['revertTo'];
      if (typeof at !== 'string') return { ...view, icon: 'restore', summary: $localize`:@@audit.reverted.group:ha annullato una modifica del gruppo` };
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
      return {
        ...view,
        icon: 'restore',
        summary: $localize`:@@audit.reverted.groupTo:ha riportato il gruppo al ${formatDateTime(at)}:when:`,
        subject: '',
        changes: [],
        details,
      };
    }
    default:
      return view;
  }
}
