import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { API_BASE_URL, type AuditEvent } from '../http/api';
import { DeviceGroups } from '../group/device-groups';
import { GroupSession } from '../group/session';
import { OFFLINE_IDB } from '../offline/offline-store';
import { OfflineSync } from '../offline/offline-sync';
import { News, SEEN_KEY, namesText, newsBadgeText, newsCountText, readMarkers } from './news';

// Il servizio delle novità con sessione, sincronizzazione e IndexedDB veri; un finto server al posto di fetch.

const TOKEN = 'token-del-gruppo-novita-0123456789';
const ANNA = 'aaaaaaaa-0000-0000-0000-000000000001';
const BRUNO = 'bbbbbbbb-0000-0000-0000-000000000002';

function event(id: number, actorMemberId: string | null, actor: string): AuditEvent {
  return {
    id,
    createdAt: new Date(Date.UTC(2026, 11, 1, 10, id)).toISOString(),
    actor,
    actorMemberId,
    action: 'created',
    entityType: 'entry',
    entityId: `e${id}`,
    before: null,
    after: { description: `Spesa ${id}`, type: 'expense', totalCents: 1000, paidById: BRUNO, shares: [{ memberId: ANNA, amountCents: 1000 }] },
    actorVerified: false,
  } as AuditEvent;
}

function fakeServer() {
  const state = { offline: false, audit: [event(1, null, 'admin')] };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL((input as Request).url);
    if (state.offline) throw new TypeError('Failed to fetch');
    switch (url.pathname) {
      case '/api/me':
        return json({ group: { id: 'g1', name: 'Vacanze', currency: 'EUR', isArchived: false }, member: null });
      case '/api/members':
        return json([
          { id: ANNA, name: 'Anna', isArchived: false },
          { id: BRUNO, name: 'Bruno', isArchived: false },
        ]);
      case '/api/balances':
        return json({ balances: [] });
      case '/api/settlements':
        return json([]);
      case '/api/audit':
        return json({ items: [...state.audit].reverse(), page: 1, pageSize: 500, totalCount: state.audit.length });
      case '/api/entries':
        return json({ items: [], page: 1, pageSize: 500, totalCount: 0 });
      default:
        return new Response('{}', { status: 404 });
    }
  };
  return { state, fetch };
}

function setup(server: ReturnType<typeof fakeServer>, idb = new IDBFactory()) {
  TestBed.resetTestingModule();
  vi.stubGlobal('fetch', server.fetch);
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: '**', children: [] }]), { provide: OFFLINE_IDB, useValue: idb }, { provide: API_BASE_URL, useValue: 'http://localhost' }],
  });
  return {
    idb,
    devices: TestBed.inject(DeviceGroups),
    session: TestBed.inject(GroupSession),
    sync: TestBed.inject(OfflineSync),
    news: TestBed.inject(News),
  };
}

/** Apre il gruppo come Anna e aspetta una sincronizzazione completa. */
async function openAsAnna(t: ReturnType<typeof setup>): Promise<void> {
  if (!t.devices.groups().length) {
    t.devices.save({ groupId: 'g1', token: TOKEN, name: 'Vacanze', isArchived: false });
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
  }
  await t.session.ensureLoaded().catch(() => undefined);
  TestBed.tick();
}

async function sync(t: ReturnType<typeof setup>): Promise<void> {
  await t.sync.run();
  TestBed.tick();
}

describe('News: novità dall\'ultima visita', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('alla prima visita il segno parte dall\'ultimo evento: nessuna novità', async () => {
    const server = fakeServer();
    server.state.audit.push(event(2, BRUNO, 'Bruno'), event(3, BRUNO, 'Bruno'));
    const t = setup(server);
    await openAsAnna(t);
    await sync(t);
    await vi.waitFor(() => expect(t.news.marker()?.id).toBe(3));
    expect(t.news.count()).toBe(0);
    expect(readMarkers(localStorage)['g1'].id).toBe(3);
  });

  it('conta le modifiche degli altri dopo la sincronizzazione, non le proprie; «Segna come viste» le azzera', async () => {
    const server = fakeServer();
    const t = setup(server);
    await openAsAnna(t);
    await sync(t);
    await vi.waitFor(() => expect(t.news.marker()?.id).toBe(1));

    server.state.audit.push(event(2, BRUNO, 'Bruno'), event(3, ANNA, 'Anna'), event(4, null, 'anonimo'));
    await sync(t);
    await vi.waitFor(() => expect(t.news.count()).toBe(2));
    expect(t.news.actors()).toEqual(['anonimo', 'Bruno']);
    expect(t.news.partial()).toBe(false);
    expect([...t.news.entries().keys()]).toEqual(['e4', 'e2']);
    expect(t.news.mineCount()).toBe(2);

    t.news.markSeen();
    expect(t.news.count()).toBe(0);
    expect(readMarkers(localStorage)['g1'].id).toBe(4);
    // Il segno non torna indietro.
    t.news.markSeen(event(2, BRUNO, 'Bruno'));
    expect(t.news.marker()?.id).toBe(4);
  });

  it('riaprendo l\'app senza rete le novità si contano dalle attività salvate sul dispositivo', async () => {
    const server = fakeServer();
    const first = setup(server);
    await openAsAnna(first);
    await sync(first);
    await vi.waitFor(() => expect(first.news.marker()?.id).toBe(1));
    server.state.audit.push(event(2, BRUNO, 'Bruno'));
    await sync(first);
    await vi.waitFor(() => expect(first.news.count()).toBe(1));

    server.state.offline = true;
    const t = setup(server, first.idb);
    await openAsAnna(t);
    await vi.waitFor(() => expect(t.news.count()).toBe(1));
    expect(t.session.offline()).toBe(true);
    expect(t.news.actors()).toEqual(['Bruno']);
  });

  it('il segno si toglie con il gruppo e segue le altre schede', async () => {
    const server = fakeServer();
    const t = setup(server);
    await openAsAnna(t);
    await sync(t);
    await vi.waitFor(() => expect(readMarkers(localStorage)['g1']).toBeTruthy());

    // Un'altra scheda segna come visto fino all'evento 9.
    localStorage.setItem(SEEN_KEY, JSON.stringify({ g1: { id: 9, at: '2026-12-01T10:09:00.000Z' } }));
    window.dispatchEvent(new StorageEvent('storage', { key: SEEN_KEY, storageArea: localStorage }));
    expect(t.news.marker()?.id).toBe(9);

    t.devices.remove('g1');
    TestBed.tick();
    expect(readMarkers(localStorage)).toEqual({});
  });

  it('legge da localStorage solo segni validi', () => {
    localStorage.setItem(SEEN_KEY, JSON.stringify({ a: { id: 3, at: 'x' }, b: { id: '3', at: 'x' }, c: null, d: { id: 1.5, at: 'x' } }));
    expect(readMarkers(localStorage)).toEqual({ a: { id: 3, at: 'x' } });
    localStorage.setItem(SEEN_KEY, 'non json');
    expect(readMarkers(localStorage)).toEqual({});
  });

  it('testi: badge, conteggio e nomi', () => {
    expect(newsBadgeText(3, false)).toBe('3');
    expect(newsBadgeText(120, false)).toBe('99+');
    expect(newsBadgeText(40, true)).toBe('40+');
    expect(newsCountText(1, false)).toBe('1 novità');
    expect(newsCountText(40, true)).toBe('almeno 40 novità');
    expect(namesText(['Bruno'])).toBe('Bruno');
    expect(namesText(['Bruno', 'Carla'])).toBe('Bruno e Carla');
    expect(namesText(['Bruno', 'Carla', 'Dario'])).toBe('Bruno, Carla e Dario');
    expect(namesText(['Bruno', 'Carla', 'Dario', 'Elena'])).toBe('Bruno, Carla e altre 2 persone');
  });
});
