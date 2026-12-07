import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { API_BASE_URL, MEMBER_HEADER } from '../http/api';
import { Connectivity } from '../http/connectivity';
import { DeviceGroups } from '../group/device-groups';
import { type GroupSnapshot, OFFLINE_IDB, OfflineStore } from './offline-store';
import { OfflineSync } from './offline-sync';
import { GroupSession } from '../group/session';

// Sessione, sincronizzazione e pulizia dei dati offline, con un finto server al posto di fetch.

const TOKEN_A = 'token-del-gruppo-a-0123456789';
const TOKEN_B = 'token-del-gruppo-b-0123456789';

interface FakeGroup {
  name: string;
  members: { id: string; name: string; isArchived: boolean }[];
  entries: { id: string; date: string; createdAt: string; description: string; deletedAt: string | null }[];
}

function entries(n: number, prefix: string): FakeGroup['entries'] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${String(i).padStart(4, '0')}`,
    date: '2026-12-01',
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n - i)).toISOString(),
    description: `Spesa ${prefix}${i}`,
    deletedAt: null,
  }));
}

function fakeServer(groups: Record<string, FakeGroup>) {
  const state = { offline: false, revoked: new Set<string>(), requests: [] as { path: string; token: string; member: string | null; bypass: boolean }[] };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const req = input as Request;
    const url = new URL(req.url);
    const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
    state.requests.push({ path: url.pathname, token, member: req.headers.get(MEMBER_HEADER), bypass: req.headers.has('ngsw-bypass') });
    if (state.offline) throw new TypeError('Failed to fetch');
    const g = groups[token];
    if (!g || state.revoked.has(token)) return json({ title: 'Non autorizzato' }, 401);
    switch (url.pathname) {
      case '/api/me':
        return json({ group: { id: token, name: g.name, currency: 'EUR', isArchived: false }, member: null });
      case '/api/members':
        return json(g.members);
      case '/api/balances':
        return json({ balances: g.members.map((m) => ({ memberId: m.id, memberName: m.name, balanceCents: 0, isArchived: false })) });
      case '/api/settlements':
        return json([]);
      case '/api/audit':
        return json({ items: [{ id: 1, entityType: 'group', action: 'created', entityId: null }], page: 1, pageSize: 500, totalCount: 1 });
      case '/api/entries': {
        const page = Number(url.searchParams.get('page'));
        const size = Number(url.searchParams.get('pageSize'));
        return json({ items: g.entries.slice((page - 1) * size, page * size), page, pageSize: size, totalCount: g.entries.length });
      }
      default:
        return json({}, 404);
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
    store: TestBed.inject(OfflineStore),
    connectivity: TestBed.inject(Connectivity),
  };
}

const groups = (): Record<string, FakeGroup> => ({
  [TOKEN_A]: { name: 'Montagna', members: [{ id: 'anna', name: 'Anna', isArchived: false }], entries: entries(1203, 'a') },
  [TOKEN_B]: { name: 'Mare', members: [{ id: 'bruno', name: 'Bruno', isArchived: false }], entries: entries(2, 'b') },
});

describe('dati offline: sessione e sincronizzazione', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('sincronizza tutti i movimenti (più pagine) e i dati del gruppo; le richieste non passano dal service worker', async () => {
    const server = fakeServer(groups());
    const t = setup(server);
    t.devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
    await t.session.ensureLoaded();
    await t.sync.run();

    const saved = await t.store.group('ga');
    expect(saved?.me.group.name).toBe('Montagna');
    expect(saved?.members.map((m) => m.name)).toEqual(['Anna']);
    expect(saved?.balances).toHaveLength(1);
    expect(saved?.audit).toHaveLength(1);
    expect(await t.store.entries('ga')).toHaveLength(1203);
    expect(t.sync.syncedAt()).toBe(saved?.syncedAt);
    // 1203 movimenti = 3 pagine da 500, compresi gli eliminati.
    expect(server.state.requests.filter((r) => r.path === '/api/entries')).toHaveLength(3);
    expect(server.state.requests.every((r) => r.bypass)).toBe(true);
  });

  it('senza rete la sessione parte dai dati salvati; senza dati salvati resta l\'errore', async () => {
    const server = fakeServer(groups());
    const first = setup(server);
    first.devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
    await first.session.ensureLoaded();
    await first.sync.run();

    // Riapertura dell'app senza rete: stesso dispositivo (localStorage e IndexedDB), nuova istanza.
    server.state.offline = true;
    const t = setup(server, first.idb);
    await t.session.ensureLoaded();
    await t.session.refresh();
    expect(t.session.loadState()).toBe('loaded');
    expect(t.session.groupName()).toBe('Montagna');
    expect(t.session.members().map((m) => m.name)).toEqual(['Anna']);
    expect(t.session.offline()).toBe(true);
    expect(t.session.canEdit()).toBe(false);

    // Un gruppo mai sincronizzato su questo dispositivo: niente da mostrare.
    t.devices.save({ groupId: 'gb', token: TOKEN_B, name: 'Mare', isArchived: false });
    await expect(t.session.refresh()).rejects.toThrow('Connessione non riuscita');
    expect(t.session.loadState()).toBe('error');
    expect(t.session.members()).toEqual([]);
  });

  it('al ritorno della rete ricarica dal server e avvisa le pagine', async () => {
    const data = groups();
    const server = fakeServer(data);
    const first = setup(server);
    first.devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
    await first.session.ensureLoaded();
    await first.sync.run();

    server.state.offline = true;
    const t = setup(server, first.idb);
    await t.session.ensureLoaded();
    await t.session.refresh();
    expect(t.session.offline()).toBe(true);
    const version = t.session.version();

    data[TOKEN_A].members.push({ id: 'carla', name: 'Carla', isArchived: false });
    server.state.offline = false;
    window.dispatchEvent(new Event('online'));
    TestBed.tick();
    await vi.waitFor(() => expect(t.session.version()).toBe(version + 1));
    expect(t.session.offline()).toBe(false);
    expect(t.session.canEdit()).toBe(true);
    expect(t.session.members().map((m) => m.name)).toEqual(['Anna', 'Carla']);
  });

  it('i gruppi restano separati e la sincronizzazione usa il token del suo gruppo anche se nel frattempo si cambia', async () => {
    const server = fakeServer(groups());
    const t = setup(server);
    t.devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
    await t.session.ensureLoaded();
    const running = t.sync.run();
    // Cambio di gruppo a sincronizzazione in corso.
    t.devices.save({ groupId: 'gb', token: TOKEN_B, name: 'Mare', isArchived: false });
    t.session.switchTo('gb');
    await running;
    await t.session.refresh();
    await t.sync.run();

    expect(await t.store.entries('ga')).toHaveLength(1203);
    expect((await t.store.entries('ga')).every((e) => e.id.startsWith('a'))).toBe(true);
    expect((await t.store.entries('gb')).map((e) => e.id)).toEqual(['b0000', 'b0001']);
    expect((await t.store.group('ga'))?.me.group.name).toBe('Montagna');
    expect((await t.store.group('gb'))?.me.group.name).toBe('Mare');
  });

  it('«Rimuovi dal dispositivo» elimina i dati offline del gruppo e solo quelli', async () => {
    const server = fakeServer(groups());
    const t = setup(server);
    for (const [groupId, token] of [['ga', TOKEN_A], ['gb', TOKEN_B]] as const) {
      t.devices.save({ groupId, token, name: groupId, isArchived: false });
      t.session.switchTo(groupId);
      await t.session.refresh();
      await t.sync.run();
    }
    expect(await t.store.group('ga')).not.toBeNull();

    t.devices.remove('ga');
    await vi.waitFor(async () => expect(await t.store.group('ga')).toBeNull());
    expect(await t.store.entries('ga')).toEqual([]);
    expect(await t.store.entries('gb')).toHaveLength(2);
  });

  it('link revocato (401): il gruppo diventa non valido e i suoi dati offline vengono eliminati', async () => {
    const server = fakeServer(groups());
    const t = setup(server);
    t.devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
    await t.session.ensureLoaded();
    await t.sync.run();
    expect(await t.store.entries('ga')).toHaveLength(1203);

    server.state.revoked.add(TOKEN_A);
    await t.session.refresh().catch(() => undefined);
    TestBed.tick();
    expect(t.devices.groups()[0].invalid).toBe(true);
    await vi.waitFor(async () => expect(await t.store.group('ga')).toBeNull());
    expect(await t.store.entries('ga')).toEqual([]);

    // Una sincronizzazione rimasta in coda non riscrive i dati di un gruppo revocato.
    await t.sync.run();
    expect(await t.store.group('ga')).toBeNull();
  });

  it('all\'avvio elimina i dati rimasti di gruppi che non sono più sul dispositivo', async () => {
    const idb = new IDBFactory();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: OFFLINE_IDB, useValue: idb }] });
    await TestBed.inject(OfflineStore).save({ groupId: 'orfano', syncedAt: 'x', entries: [{ id: 'e1' }] } as unknown as GroupSnapshot);

    const t = setup(fakeServer(groups()), idb);
    await vi.waitFor(async () => expect(await t.store.group('orfano')).toBeNull());
    expect(await t.store.entries('orfano')).toEqual([]);
  });
});
