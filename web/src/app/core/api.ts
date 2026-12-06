import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import createClient, { type Client, type Middleware } from 'openapi-fetch';
import type { components, paths } from '../api/schema';
import { Connectivity } from './connectivity';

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
export type ApiClient = Client<paths>;

export const MEMBER_HEADER = 'X-PandaCount-Member';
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
}

export interface ApiStatusHandlers {
  /** 401 con il token di un gruppo salvato: link non valido o revocato. */
  unauthorized(token: string): void;
  /** 429: secondi da aspettare (Retry-After). */
  rateLimited(seconds: number): void;
}

/**
 * Middleware per le chiamate di un gruppo: `Authorization: Bearer <token>` e `X-PandaCount-Member`.
 * Un header già presente nella richiesta (es. l'ingresso da un link nuovo) non viene sovrascritto.
 */
export function groupAuthMiddleware(credentials: () => GroupCredentials | null, handlers: ApiStatusHandlers): Middleware {
  return {
    onRequest({ request }) {
      request.headers.set(SW_BYPASS_HEADER, 'true');
      const c = credentials();
      if (c && !request.headers.has('Authorization')) {
        request.headers.set('Authorization', `Bearer ${c.token}`);
        if (c.memberId && !request.headers.has(MEMBER_HEADER)) request.headers.set(MEMBER_HEADER, c.memberId);
      }
      return request;
    },
    onResponse({ request, response }) {
      if (response.status === 401) {
        const auth = request.headers.get('Authorization') ?? '';
        if (auth.startsWith('Bearer ')) handlers.unauthorized(auth.slice(7));
      } else if (response.status === 429) {
        handlers.rateLimited(retryAfterSeconds(response.headers.get('Retry-After')));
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

/** Retry-After in secondi (intero o data HTTP); 60 se manca o non è leggibile. */
export function retryAfterSeconds(value: string | null, now = Date.now()): number {
  if (!value) return 60;
  if (/^\d+$/.test(value.trim())) return Math.max(1, Number(value.trim()));
  const date = Date.parse(value);
  return Number.isNaN(date) ? 60 : Math.max(1, Math.ceil((date - now) / 1000));
}

/** Errore di una chiamata, con il messaggio (in italiano) da mostrare all'utente. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fieldErrors: Record<string, string[]> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ProblemLike {
  title?: string | null;
  detail?: string | null;
  errors?: Record<string, string[]>;
}

/** Messaggio leggibile per un errore dell'API (ProblemDetails) o di rete. */
export function errorMessage(status: number, body: unknown): string {
  const p = (typeof body === 'object' && body !== null ? body : {}) as ProblemLike;
  const fieldMessages = p.errors ? Object.values(p.errors).flat() : [];
  if (fieldMessages.length) return fieldMessages.join(' ');
  if (p.detail) return p.detail;
  switch (status) {
    case 401:
      return 'Link non valido o revocato.';
    case 404:
      return 'Elemento non trovato: forse è stato eliminato.';
    case 409:
      return p.title ?? 'Operazione non possibile: il gruppo è archiviato o i dati sono cambiati.';
    case 413:
      return p.title ?? 'File troppo grande.';
    case 429:
      return 'Troppe richieste: riprova tra poco.';
    default:
      return p.title ?? (status >= 500 ? 'Il server non risponde correttamente. Riprova tra poco.' : 'Richiesta non valida.');
  }
}

export const NETWORK_ERROR_MESSAGE = 'Connessione non riuscita. Controlla la rete e riprova.';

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

/** Risultato di openapi-fetch → dati, oppure ApiError. */
export async function unwrap<T>(call: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let result: { data?: T; error?: unknown; response: Response };
  try {
    result = await call;
  } catch {
    throw new ApiError(0, NETWORK_ERROR_MESSAGE);
  }
  const { data, error, response } = result;
  if (!response.ok) {
    const p = (typeof error === 'object' && error !== null ? error : {}) as ProblemLike;
    throw new ApiError(response.status, errorMessage(response.status, error), p.errors ?? {});
  }
  return data as T;
}

/** Stato globale delle chiamate: attesa per il rate limit (secondi). */
@Injectable({ providedIn: 'root' })
export class ApiStatus {
  readonly rateLimitedUntil = signal<number | null>(null);
  /** Token che il server ha rifiutato con 401 (gestito da GroupSession). */
  readonly rejectedToken = signal<string | null>(null);

  rateLimited(seconds: number): void {
    this.rateLimitedUntil.set(Date.now() + seconds * 1000);
  }
}

/** Client per le API di gruppo. Le credenziali le fornisce GroupSession. */
@Injectable({ providedIn: 'root' })
export class GroupApi {
  private readonly status = inject(ApiStatus);
  private credentials: () => GroupCredentials | null = () => null;
  readonly client: ApiClient = createClient<paths>({ baseUrl: inject(API_BASE_URL) });

  constructor() {
    this.client.use(connectivityMiddleware(inject(Connectivity)));
    this.client.use(
      groupAuthMiddleware(
        () => this.credentials(),
        {
          unauthorized: (token) => this.status.rejectedToken.set(token),
          rateLimited: (s) => this.status.rateLimited(s),
        },
      ),
    );
  }

  setCredentials(provider: () => GroupCredentials | null): void {
    this.credentials = provider;
  }

  /** Header per le richieste fatte a mano (download/upload) con le stesse regole del middleware. */
  authHeaders(): Record<string, string> {
    const c = this.credentials();
    if (!c) return {};
    const h: Record<string, string> = { Authorization: `Bearer ${c.token}`, [SW_BYPASS_HEADER]: 'true' };
    if (c.memberId) h[MEMBER_HEADER] = c.memberId;
    return h;
  }
}
