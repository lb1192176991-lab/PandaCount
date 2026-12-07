import createClient from 'openapi-fetch';
import type { paths } from '../../api/schema';
import { MEMBER_HEADER, MEMBER_KEY_HEADER, adminAuthMiddleware, credentialHeaders, errorMessage, groupAuthMiddleware, retryAfterSeconds, unwrap } from './api';

function clientWith(responder: (req: Request) => Response) {
  const seen: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: async (req: Request) => {
      seen.push(req);
      return responder(req);
    },
  });
  return { client, seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('groupAuthMiddleware (interceptor)', () => {
  it('aggiunge Authorization e X-PandaCount-Member', async () => {
    const { client, seen } = clientWith(() => json(200, { group: {}, member: null }));
    client.use(groupAuthMiddleware(() => ({ token: 'tok', memberId: 'm1' }), { unauthorized: () => undefined, rateLimited: () => undefined }));
    await client.GET('/api/me');
    expect(seen[0].headers.get('Authorization')).toBe('Bearer tok');
    expect(seen[0].headers.get(MEMBER_HEADER)).toBe('m1');
  });

  it('senza membro scelto non manda l\'header; senza credenziali non manda nulla', async () => {
    const { client, seen } = clientWith(() => json(200, {}));
    let creds: { token: string; memberId: string | null } | null = { token: 'tok', memberId: null };
    client.use(groupAuthMiddleware(() => creds, { unauthorized: () => undefined, rateLimited: () => undefined }));
    await client.GET('/api/me');
    expect(seen[0].headers.has(MEMBER_HEADER)).toBe(false);
    creds = null;
    await client.GET('/api/me');
    expect(seen[1].headers.has('Authorization')).toBe(false);
  });

  it('non sovrascrive un Authorization esplicito (ingresso da un link nuovo)', async () => {
    const { client, seen } = clientWith(() => json(200, {}));
    client.use(groupAuthMiddleware(() => ({ token: 'vecchio', memberId: 'm1' }), { unauthorized: () => undefined, rateLimited: () => undefined }));
    await client.GET('/api/me', { headers: { Authorization: 'Bearer nuovo' } });
    expect(seen[0].headers.get('Authorization')).toBe('Bearer nuovo');
    expect(seen[0].headers.has(MEMBER_HEADER)).toBe(false);
  });

  it('con un X-PandaCount-Member esplicito aggiunge solo il token (niente chiave salvata)', async () => {
    const { client, seen } = clientWith(() => json(200, {}));
    client.use(groupAuthMiddleware(() => ({ token: 'tok', memberId: 'm1', memberKey: 'k1' }), { unauthorized: () => undefined, rateLimited: () => undefined }));
    await client.GET('/api/me', { headers: { [MEMBER_HEADER]: 'm2' } });
    expect(seen[0].headers.get('Authorization')).toBe('Bearer tok');
    expect(seen[0].headers.get(MEMBER_HEADER)).toBe('m2');
    expect(seen[0].headers.has(MEMBER_KEY_HEADER)).toBe(false);
  });

  it('401 segnala il token rifiutato, 429 il tempo di attesa', async () => {
    const unauthorized: string[] = [];
    const waits: number[] = [];
    let status = 401;
    const { client } = clientWith(() => json(status, { title: 'x' }, status === 429 ? { 'Retry-After': '42' } : {}));
    client.use(groupAuthMiddleware(() => ({ token: 'tok', memberId: null }), { unauthorized: (t) => unauthorized.push(t), rateLimited: (s) => waits.push(s) }));
    await expect(unwrap(client.GET('/api/me'))).rejects.toMatchObject({ status: 401, message: 'Link non valido o revocato.' });
    status = 429;
    await expect(unwrap(client.GET('/api/me'))).rejects.toMatchObject({ status: 429 });
    expect(unauthorized).toEqual(['tok']);
    expect(waits).toEqual([42]);
  });
});

describe('credentialHeaders', () => {
  it('token, poi membro e chiave solo se ci sono', () => {
    expect(credentialHeaders({ token: 'tok', memberId: null, memberKey: 'k' })).toEqual({ Authorization: 'Bearer tok' });
    expect(credentialHeaders({ token: 'tok', memberId: 'm1' })).toEqual({ Authorization: 'Bearer tok', [MEMBER_HEADER]: 'm1' });
    expect(credentialHeaders({ token: 'tok', memberId: 'm1', memberKey: 'k' })).toEqual({
      Authorization: 'Bearer tok',
      [MEMBER_HEADER]: 'm1',
      [MEMBER_KEY_HEADER]: 'k',
    });
  });
});

describe('adminAuthMiddleware', () => {
  it('usa il token admin in memoria', async () => {
    const { client, seen } = clientWith(() => json(200, []));
    client.use(adminAuthMiddleware(() => 'admin-token', { rateLimited: () => undefined }));
    await client.GET('/api/admin/groups');
    expect(seen[0].headers.get('Authorization')).toBe('Bearer admin-token');
  });
});

describe('errori', () => {
  it('Retry-After in secondi o come data', () => {
    expect(retryAfterSeconds('30')).toBe(30);
    expect(retryAfterSeconds(null)).toBe(60);
    expect(retryAfterSeconds(new Date(1_000_000 + 5000).toUTCString(), 1_000_000)).toBe(5);
  });

  it('messaggi di validazione dal ProblemDetails', () => {
    expect(errorMessage(400, { title: 'Dati non validi', errors: { shares: ['La somma non torna.'] } })).toBe('La somma non torna.');
    expect(errorMessage(409, {})).toContain('archiviato');
  });

  it('errore di rete', async () => {
    await expect(unwrap(Promise.reject(new TypeError('fetch failed')))).rejects.toMatchObject({ status: 0 });
  });
});
