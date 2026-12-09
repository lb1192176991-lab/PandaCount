import { type Entry, type Me, errorMessage, isMemberKeyCode, retryAfterSeconds } from '../http/api';
import { type PendingEntry, type PendingFailure, compareSeq } from './outbox-store';

// Invio dei movimenti da inviare di un gruppo, senza Angular: le chiamate arrivano da fuori (SendDeps), così
// l'ordine, i nuovi tentativi e la gestione degli errori si provano nei test senza rete né IndexedDB.

/** `code` del 422 quando la chiave di idempotenza è già servita per un movimento con altri dati (ProblemCodes). */
export const IDEMPOTENCY_KEY_REUSED = 'idempotency_key_reused';

/** ProblemDetails come arriva dal server, con i campi che servono qui. */
export interface ProblemBody {
  title?: string | null;
  detail?: string | null;
  errors?: Record<string, string[]>;
  code?: string | null;
  entryId?: string | null;
  currentVersion?: number | null;
}

/** Esito di una chiamata: i dati, oppure lo stato HTTP (0 = la richiesta non è arrivata al server). */
export type CallResult<T> = { ok: true; data: T } | { ok: false; status: number; problem: ProblemBody; retryAfterSeconds: number | null };

interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** Risultato di openapi-fetch → CallResult, senza eccezioni (anche per gli errori di rete). */
export async function callResult<T>(call: Promise<FetchResult<T>>): Promise<CallResult<T>> {
  let r: FetchResult<T>;
  try {
    r = await call;
  } catch {
    return { ok: false, status: 0, problem: {}, retryAfterSeconds: null };
  }
  if (r.response.ok) return { ok: true, data: r.data as T };
  const problem = (typeof r.error === 'object' && r.error !== null ? r.error : {}) as ProblemBody;
  const retry = r.response.status === 429 ? retryAfterSeconds(r.response.headers.get('Retry-After')) : null;
  return { ok: false, status: r.response.status, problem, retryAfterSeconds: retry };
}

export interface SendDeps {
  /** /api/me del gruppo (senza dichiarare un membro): valuta attuale del gruppo. */
  me(): Promise<CallResult<Me>>;
  /** POST /api/entries con `Idempotency-Key: item.id`, dichiarando `item.memberId` (con la sua chiave, se c'è). */
  post(item: PendingEntry): Promise<CallResult<Entry>>;
  /** PUT /api/entries/{entryId} con i dati di `item` ed `expectedVersion`. */
  put(item: PendingEntry, entryId: string, expectedVersion: number): Promise<CallResult<Entry>>;
  /**
   * Aggiorna lo stato del movimento salvato, solo se nel frattempo non è stato modificato o scartato (stesso
   * `updatedAt`): restituisce il movimento aggiornato, o null se non c'è più o è cambiato.
   */
  patch(item: PendingEntry, fields: Partial<PendingEntry>): Promise<PendingEntry | null>;
  /** Toglie dalla coda il movimento arrivato al server, se nel frattempo non è stato modificato. */
  remove(item: PendingEntry): Promise<void>;
}

/** Perché l'invio si è fermato prima della fine: si riprova più tardi, senza toccare i movimenti. */
export type StopReason = 'offline' | 'rateLimited' | 'server' | 'unauthorized';

export interface SendOutcome {
  /** Movimenti arrivati al server (com'erano nella risposta). */
  sent: Entry[];
  /** Movimenti rifiutati in questo giro: restano in coda con il motivo, in attesa di una scelta dell'utente. */
  failed: PendingEntry[];
  stop: StopReason | null;
  /** Con `stop: 'rateLimited'`: secondi da aspettare (Retry-After). */
  retryAfterSeconds: number | null;
}

/** Un errore che non dice nulla sul movimento: si ferma tutto e si riprova più tardi. */
function stopFor(r: { status: number; problem: ProblemBody; retryAfterSeconds: number | null }): StopReason | null {
  if (r.status === 0) return 'offline';
  if (r.status === 401) return 'unauthorized';
  if (r.status === 429 && !isMemberKeyCode(r.problem.code)) return 'rateLimited';
  if (r.status === 408 || r.status >= 500) return 'server';
  return null;
}

/** Motivo e messaggio di un rifiuto definitivo (4xx) del movimento. */
export function failureFor(status: number, problem: ProblemBody): { failure: PendingFailure; error: string } {
  if ((status === 403 || status === 429) && isMemberKeyCode(problem.code)) return { failure: 'member', error: memberMessage() };
  if (status === 409 && problem.code === 'entry_conflict') return { failure: 'conflict', error: conflictMessage() };
  if (status === 409) return { failure: 'archived', error: errorMessage(status, problem) };
  return { failure: 'invalid', error: errorMessage(status, problem) };
}

export function memberMessage(): string {
  return $localize`:@@core.offline.outbox.member:Il nome con cui l'hai scritto è protetto e questo dispositivo non ne ha la chiave. Aprilo e salvalo di nuovo (verrà inviato con il nome che usi adesso), oppure scartalo.`;
}

export function conflictMessage(): string {
  return $localize`:@@core.offline.outbox.conflict:Era già arrivato al server e nel frattempo qualcuno l'ha modificato: la correzione fatta su questo dispositivo non è stata applicata. Controlla il movimento nell'elenco e scarta questa copia.`;
}

export function currencyMessage(from: string, to: string): string {
  return $localize`:@@core.offline.outbox.currency:La valuta del gruppo è cambiata da ${from}:from: a ${to}:to: dopo che l'hai scritto: controlla gli importi prima di inviarlo.`;
}

/** I messaggi del server citano i membri per id (es. un membro eliminato nel frattempo): qui si mostra il nome. */
function withNames(error: string, names: Record<string, string>): string {
  let out = error;
  for (const [id, name] of Object.entries(names)) out = out.split(id).join(name);
  return out;
}

/**
 * Invia in ordine i movimenti in attesa (non quelli rifiutati, che aspettano l'utente) di un gruppo.
 * - Prima dell'invio il movimento viene segnato `sent`: se la risposta si perde, il prossimo tentativo usa la
 *   stessa chiave e il server risponde con il movimento già creato (niente doppioni).
 * - Rete assente, 401, 429 e 5xx fermano l'invio: il movimento resta com'era e si riprova più tardi.
 * - Un rifiuto dei dati (4xx) non blocca la coda: il movimento resta, segnato con il motivo, e si passa al successivo.
 * - 422 `idempotency_key_reused`: il movimento era già arrivato e poi è stato corretto qui; se sul server non è
 *   cambiato (versione 1) la correzione si applica con un PUT, altrimenti si segnala il conflitto.
 */
export async function sendQueue(items: readonly PendingEntry[], deps: SendDeps): Promise<SendOutcome> {
  const outcome: SendOutcome = { sent: [], failed: [], stop: null, retryAfterSeconds: null };
  const queue = items.filter((i) => i.status === 'pending').sort(compareSeq);
  if (!queue.length) return outcome;

  const stop = (r: { status: number; problem: ProblemBody; retryAfterSeconds: number | null }): boolean => {
    const reason = stopFor(r);
    if (!reason) return false;
    outcome.stop = reason;
    outcome.retryAfterSeconds = reason === 'rateLimited' ? r.retryAfterSeconds : null;
    return true;
  };
  const fail = async (item: PendingEntry, failure: PendingFailure, error: string) => {
    const saved = await deps.patch(item, { status: 'failed', failure, error: withNames(error, item.names) });
    if (saved) outcome.failed.push(saved);
  };

  const me = await deps.me();
  if (!me.ok) {
    if (!stop(me)) outcome.stop = 'server';
    return outcome;
  }
  const currency = me.data.group.currency;

  for (const item of queue) {
    if (item.groupCurrency !== currency) {
      await fail(item, 'currency', currencyMessage(item.groupCurrency, currency));
      continue;
    }
    const marked = await deps.patch(item, { sent: true, attempts: item.attempts + 1 });
    if (!marked) continue; // scartato o modificato nel frattempo: lo prende il prossimo giro
    const r = await deps.post(marked);
    if (r.ok) {
      await deps.remove(marked);
      outcome.sent.push(r.data);
      continue;
    }
    if (stop(r)) return outcome;
    if (r.status === 422 && r.problem.code === IDEMPOTENCY_KEY_REUSED && typeof r.problem.entryId === 'string') {
      if (r.problem.currentVersion !== 1) {
        await fail(marked, 'conflict', conflictMessage());
        continue;
      }
      const fixed = await deps.put(marked, r.problem.entryId, 1);
      if (fixed.ok) {
        await deps.remove(marked);
        outcome.sent.push(fixed.data);
        continue;
      }
      if (stop(fixed)) return outcome;
      const f = failureFor(fixed.status, fixed.problem);
      await fail(marked, f.failure, f.error);
      continue;
    }
    const f = failureFor(r.status, r.problem);
    await fail(marked, f.failure, f.error);
  }
  return outcome;
}
