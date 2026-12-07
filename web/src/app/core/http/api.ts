import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import createClient, { type Client, type Middleware } from 'openapi-fetch';
import { Subject } from 'rxjs';
import type { components, paths } from '../../api/schema';
import { Connectivity } from './connectivity';
import { DeviceGroups, type SavedGroup, memberKeyOf } from '../group/device-groups';

// Client generato da docs/openapi.json (openapi-typescript) + openapi-fetch (wrapper tipizzato di fetch).
// L'"interceptor" è un middleware di openapi-fetch: aggiunge gli header e intercetta 401/429.

export type Schemas = components['schemas'];
export type Entry = Schemas['EntryDto'];
export type Member = Schemas['MemberDto'];
export type EntryType = Schemas['EntryType'];
export type AuditEvent = Schemas['AuditEventDto'];
export type AdminGroup = Schemas['AdminGroupDto'];
export type GroupLink = Schemas['GroupLinkDto'];
export type ImportResult = Schemas['ImportResultDto'];
export type Balance = Schemas['BalanceDto'];
export type Settlement = Schemas['SettlementDto'];
export type Me = Schemas['MeDto'];
export type MemberKey = Schemas['MemberKeyDto'];
export type AdminMember = Schemas['AdminMemberDto'];
export type ApiClient = Client<paths>;

export const MEMBER_HEADER = 'X-PandaCount-Member';
/** Chiave del dispositivo per un nome protetto: viaggia solo in questo header, mai in un URL. */
export const MEMBER_KEY_HEADER = 'X-PandaCount-Member-Key';
/** Chiave nuova da registrare (POST /api/members/{id}/keys). */
export const NEW_MEMBER_KEY_HEADER = 'X-PandaCount-New-Member-Key';

/** `code` dei 403 sui nomi protetti (ProblemCodes sul server). */
export const MEMBER_KEY_REQUIRED = 'member_key_required';
export const MEMBER_KEY_INVALID = 'member_key_invalid';

/** Il 403 dice che il nome dichiarato in X-PandaCount-Member non si può usare da questo dispositivo. */
export function isMemberKeyCode(code: string | null | undefined): boolean {
  return code === MEMBER_KEY_REQUIRED || code === MEMBER_KEY_INVALID;
}
/**
 * Con questo header il service worker di Angular ignora la richiesta: le chiamate a /api (con il token)
 * vanno dritte alla rete, non passano dal worker e non possono finire in Cache Storage. Senza rete
 * falliscono come sempre, invece di ricevere il 504 che il worker fabbrica al posto dell'errore.
 */
export const SW_BYPASS_HEADER = 'ngsw-bypass';

/** Origine dell'API (in produzione la stessa della pagina). Sostituibile nei test. */
export const API_BASE_URL = new InjectionToken<string>('API_BASE_URL', {
  providedIn: 'root',
  factory: () => globalThis.location?.origin ?? 'http://localhost',
});

export interface GroupCredentials {
  token: string;
  memberId: string | null;
  /** Chiave di questo dispositivo per `memberId`, se il nome è stato protetto qui. */
  memberKey?: string | null;
}

/** Nome protetto rifiutato dal server: la richiesta dichiarava `memberId` (con o senza chiave). */
export interface RejectedMember {
  token: string;
  memberId: string;
  /** La richiesta portava una chiave: non vale più (azzerata dall'amministrazione o rimossa). */
  hadKey: boolean;
}

/** Il rifiuto con la chiave che la richiesta portava (null: nessuna). Resta in memoria. */
export type RejectedRequest = RejectedMember & { key?: string | null };

export interface ApiStatusHandlers {
  /** 401 con il token di un gruppo salvato: link non valido o revocato. */
  unauthorized(token: string): void;
  /** 429: secondi da aspettare (Retry-After). */
  rateLimited(seconds: number): void;
  /**
   * 403 (o 429) con `code` di nome protetto su una richiesta che dichiarava un membro. `key` è la chiave che
   * la richiesta portava: chi decide la confronta con quella salvata adesso (può essere cambiata nel frattempo).
   */
  memberRejected?(rejected: RejectedMember, key: string | null): void;
}

/**
 * Header delle credenziali di un gruppo: `Authorization: Bearer <token>`, `X-PandaCount-Member` e, se il
 * nome è protetto su questo dispositivo, `X-PandaCount-Member-Key`.
 */
export function credentialHeaders(c: GroupCredentials): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${c.token}` };
  if (c.memberId) {
    headers[MEMBER_HEADER] = c.memberId;
    if (c.memberKey) headers[MEMBER_KEY_HEADER] = c.memberKey;
  }
  return headers;
}

/**
 * Middleware per le chiamate di un gruppo: aggiunge gli header di `credentialHeaders`.
 * Un header già presente nella richiesta (es. l'ingresso da un link nuovo) non viene sovrascritto: con un
 * `Authorization` proprio la richiesta resta com'è, con un `X-PandaCount-Member` proprio si aggiunge solo il token.
 */
export function groupAuthMiddleware(credentials: () => GroupCredentials | null, handlers: ApiStatusHandlers): Middleware {
  return {
    onRequest({ request }) {
      request.headers.set(SW_BYPASS_HEADER, 'true');
      const c = credentials();
      if (c && !request.headers.has('Authorization')) {
        const ownMember = request.headers.has(MEMBER_HEADER);
        const headers = credentialHeaders(ownMember ? { token: c.token, memberId: null } : c);
        for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
      }
      return request;
    },
    async onResponse({ request, response }) {
      const auth = request.headers.get('Authorization') ?? '';
      if (response.status === 401) {
        if (auth.startsWith('Bearer ')) handlers.unauthorized(auth.slice(7));
      } else if (response.status === 403 || response.status === 429) {
        // Anche il 429 per troppe chiavi sbagliate porta il code: la chiave non vale più, non serve aspettare.
        const memberId = request.headers.get(MEMBER_HEADER);
        if (memberId && auth.startsWith('Bearer ') && handlers.memberRejected && isMemberKeyCode(await problemCode(response))) {
          const key = request.headers.get(MEMBER_KEY_HEADER);
          handlers.memberRejected({ token: auth.slice(7), memberId, hadKey: key !== null }, key);
        } else if (response.status === 429) {
          handlers.rateLimited(retryAfterSeconds(response.headers.get('Retry-After')));
        }
      }
      return response;
    },
  };
}

/** Middleware per l'amministrazione: il token admin arriva da una variabile in memoria, mai da storage. */
export function adminAuthMiddleware(token: () => string | null, handlers: Pick<ApiStatusHandlers, 'rateLimited'>): Middleware {
  return {
    onRequest({ request }) {
      request.headers.set(SW_BYPASS_HEADER, 'true');
      const t = token();
      if (t) request.headers.set('Authorization', `Bearer ${t}`);
      return request;
    },
    onResponse({ response }) {
      if (response.status === 429) handlers.rateLimited(retryAfterSeconds(response.headers.get('Retry-After')));
      return response;
    },
  };
}

/** `code` del ProblemDetails di una risposta, letto da una copia (il corpo resta disponibile al chiamante). */
async function problemCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.clone().json();
    const code = typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : null;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/** Retry-After in secondi (intero o data HTTP); 60 se manca o non è leggibile. */
export function retryAfterSeconds(value: string | null, now = Date.now()): number {
  if (!value) return 60;
  if (/^\d+$/.test(value.trim())) return Math.max(1, Number(value.trim()));
  const date = Date.parse(value);
  return Number.isNaN(date) ? 60 : Math.max(1, Math.ceil((date - now) / 1000));
}

/** Errore di una chiamata, con il messaggio (tradotto, o quello del server) da mostrare all'utente. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fieldErrors: Record<string, string[]> = {},
    /** `code` del ProblemDetails, per gli errori che l'app riconosce (es. nome protetto). */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ProblemLike {
  title?: string | null;
  detail?: string | null;
  errors?: Record<string, string[]>;
  code?: string | null;
}

/** Messaggio leggibile per un errore dell'API (ProblemDetails) o di rete. */
export function errorMessage(status: number, body: unknown): string {
  const p = (typeof body === 'object' && body !== null ? body : {}) as ProblemLike;
  const fieldMessages = p.errors ? Object.values(p.errors).flat() : [];
  if (fieldMessages.length) return fieldMessages.join(' ');
  if (p.detail) return p.detail;
  switch (status) {
    case 401:
      return $localize`:@@core.http.error.unauthorized:Link non valido o revocato.`;
    case 404:
      return $localize`:@@core.http.error.notFound:Elemento non trovato: forse è stato eliminato.`;
    case 409:
      return p.title ?? $localize`:@@core.http.error.conflict:Operazione non possibile: il gruppo è archiviato o i dati sono cambiati.`;
    case 413:
      return p.title ?? $localize`:@@core.http.error.tooLarge:File troppo grande.`;
    case 429:
      return $localize`:@@core.http.error.rateLimited:Troppe richieste: riprova tra poco.`;
    default:
      return (
        p.title ??
        (status >= 500
          ? $localize`:@@core.http.error.server:Il server non risponde correttamente. Riprova tra poco.`
          : $localize`:@@core.http.error.badRequest:Richiesta non valida.`)
      );
  }
}

export function networkErrorMessage(): string {
  return $localize`:@@core.http.networkError:Connessione non riuscita. Controlla la rete e riprova.`;
}

/** La richiesta non è arrivata al server (rete assente o server irraggiungibile). */
export function isNetworkError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 0;
}

/** Segnala a Connectivity l'esito di ogni chiamata: risposta arrivata, oppure errore di rete. */
export function connectivityMiddleware(connectivity: Pick<Connectivity, 'reached' | 'failed'>): Middleware {
  return {
    onResponse({ response }) {
      connectivity.reached();
      return response;
    },
    onError() {
      connectivity.failed();
    },
  };
}

interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** Risultato di openapi-fetch → dati, oppure ApiError. */
export async function unwrap<T>(call: Promise<FetchResult<T>>): Promise<T> {
  return (await unwrapWithResponse(call)).data;
}

/** Come unwrap, con anche la risposta (es. per il nome del file in Content-Disposition). */
export async function unwrapWithResponse<T>(call: Promise<FetchResult<T>>): Promise<{ data: T; response: Response }> {
  let result: FetchResult<T>;
  try {
    result = await call;
  } catch {
    throw new ApiError(0, networkErrorMessage());
  }
  const { data, error, response } = result;
  if (!response.ok) {
    const p = (typeof error === 'object' && error !== null ? error : {}) as ProblemLike;
    throw new ApiError(response.status, errorMessage(response.status, error), p.errors ?? {}, typeof p.code === 'string' ? p.code : null);
  }
  return { data: data as T, response };
}

/**
 * Stato globale delle chiamate: attesa per il rate limit (secondi) ed eventi delle credenziali rifiutate.
 * Gli eventi sono Subject, non signal: ognuno arriva a chi ascolta appena il middleware vede la risposta, e
 * due rifiuti ravvicinati non si sovrascrivono.
 */
@Injectable({ providedIn: 'root' })
export class ApiStatus {
  readonly rateLimitedUntil = signal<number | null>(null);
  /** Token che il server ha rifiutato con 401 (gestito da CredentialGuard). */
  readonly tokenRejected = new Subject<string>();
  /** Nome protetto che il server ha rifiutato a questo dispositivo (gestito da GroupSession con CredentialGuard). */
  readonly memberRejected = new Subject<RejectedRequest>();

  rateLimited(seconds: number): void {
    this.rateLimitedUntil.set(Date.now() + seconds * 1000);
  }
}

/** Credenziali di un gruppo salvato sul dispositivo; null se non c'è o se il suo link non vale più. */
export function credentialsOf(group: SavedGroup | null): GroupCredentials | null {
  return group && !group.invalid ? { token: group.token, memberId: group.memberId, memberKey: memberKeyOf(group) } : null;
}

/** Client per le API di gruppo, con le credenziali del gruppo attivo sul dispositivo. */
@Injectable({ providedIn: 'root' })
export class GroupApi {
  private readonly status = inject(ApiStatus);
  private readonly devices = inject(DeviceGroups);
  readonly client: ApiClient = createClient<paths>({ baseUrl: inject(API_BASE_URL) });

  constructor() {
    this.client.use(connectivityMiddleware(inject(Connectivity)));
    this.client.use(
      groupAuthMiddleware(() => credentialsOf(this.devices.active()), {
        unauthorized: (token) => this.status.tokenRejected.next(token),
        rateLimited: (s) => this.status.rateLimited(s),
        memberRejected: (r, key) => this.status.memberRejected.next({ ...r, key }),
      }),
    );
  }
}
