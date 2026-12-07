import { TestBed } from '@angular/core/testing';
import createClient from 'openapi-fetch';
import type { paths } from '../../api/schema';
import { ApiError, SW_BYPASS_HEADER, adminAuthMiddleware, connectivityMiddleware, groupAuthMiddleware, isNetworkError, unwrap } from './api';
import { Connectivity } from './connectivity';

describe('Connectivity', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('offline quando il browser perde la rete; al ritorno chiede di riprovare', () => {
    const c = TestBed.inject(Connectivity);
    expect(c.offline()).toBe(false);
    window.dispatchEvent(new Event('offline'));
    expect(c.offline()).toBe(true);
    const before = c.retry();
    window.dispatchEvent(new Event('online'));
    expect(c.offline()).toBe(false);
    expect(c.retry()).toBe(before + 1);
  });

  it('offline anche se il browser si crede in rete ma la chiamata non arriva; una risposta lo smentisce', () => {
    const c = TestBed.inject(Connectivity);
    c.failed();
    expect(c.offline()).toBe(true);
    c.reached();
    expect(c.offline()).toBe(false);
  });
});

describe('client API e service worker', () => {
  const handlers = { unauthorized: () => undefined, rateLimited: () => undefined };

  it('ogni chiamata ha ngsw-bypass: non passa dal service worker e non può finire in Cache Storage', async () => {
    const seen: Request[] = [];
    const fetch = async (req: Request) => {
      seen.push(req);
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const group = createClient<paths>({ baseUrl: 'http://localhost', fetch });
    group.use(groupAuthMiddleware(() => ({ token: 'tok', memberId: null }), handlers));
    await group.GET('/api/me');
    await group.GET('/api/me', { headers: { Authorization: 'Bearer altro' } });
    const admin = createClient<paths>({ baseUrl: 'http://localhost', fetch });
    admin.use(adminAuthMiddleware(() => 'admin', handlers));
    await admin.GET('/api/admin/groups');
    expect(seen).toHaveLength(3);
    for (const req of seen) expect(req.headers.has(SW_BYPASS_HEADER)).toBe(true);
  });

  it('connectivityMiddleware: risposta (anche di errore) = in rete; errore di rete = offline', async () => {
    const events: string[] = [];
    let fail = false;
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: async () => {
        if (fail) throw new TypeError('Failed to fetch');
        return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } });
      },
    });
    client.use(connectivityMiddleware({ reached: () => events.push('reached'), failed: () => events.push('failed') }));
    await client.GET('/api/me');
    expect(events).toEqual(['reached']);
    fail = true;
    const error = await unwrap(client.GET('/api/me')).catch((e: unknown) => e);
    expect(events).toEqual(['reached', 'failed']);
    expect(isNetworkError(error)).toBe(true);
    expect(isNetworkError(new ApiError(500, 'x'))).toBe(false);
  });
});
