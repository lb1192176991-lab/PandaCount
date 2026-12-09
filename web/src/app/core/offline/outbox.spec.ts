import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { API_BASE_URL, MEMBER_HEADER } from '../http/api';
import { DeviceGroups } from '../group/device-groups';
import { Toasts } from '../ui/ui';
import { OFFLINE_IDB } from './offline-store';
import { Outbox, type PendingInput } from './outbox';
import { OUTBOX_CHANNEL, OutboxStore } from './outbox-store';

// La coda con IndexedDB vero (fake-indexeddb) e un finto server che applica l'Idempotency-Key come quello vero.

const TOKEN = 'token-del-gruppo-0123456789abcdef';

function fakeServer() {
  const state = {
    offline: false,
    currency: 'EUR',
    /** Risposta forzata per il prossimo POST (poi si torna al comportamento normale). */
    next: [] as { status: number; body?: unknown; afterCreate?: boolean }[],
    entries: new Map<string, { id: string; body: unknown }>(),
    posts: [] as { key: string | null; member: string | null; description: string }[],
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const req = input as Request;
    const url = new URL(req.url);
    if (state.offline) throw new TypeError('Failed to fetch');
    if (req.headers.get('Authorization') !== `Bearer ${TOKEN}`) return json({ title: 'Non autorizzato' }, 401);
    if (url.pathname === '/api/me') return json({ group: { id: 'g', name: 'Gita', currency: state.currency, isArchived: false }, member: null });
    if (url.pathname === '/api/entries' && req.method === 'POST') {
      const body = (await req.json()) as { description: string };
      const key = req.headers.get('Idempotency-Key');
      state.posts.push({ key, member: req.headers.get(MEMBER_HEADER), description: body.description });
      const forced = state.next.shift();
      if (forced && !forced.afterCreate) return json(forced.body ?? {}, forced.status);
      const existing = key ? state.entries.get(key) : undefined;
      const created = existing ?? { id: `e${state.entries.size + 1}`, body };
      if (key) state.entries.set(key, created);
      // Risposta persa dopo che il server ha creato il movimento.
      if (forced?.afterCreate) throw new TypeError('Failed to fetch');
      return json({ id: created.id, version: 1, ...(created.body as object) }, 201);
    }
    return json({}, 404);
  };
  return { state, fetch };
}

/** Rete assente per il finto server e per il browser (navigator.onLine), come su un dispositivo offline. */
function setOffline(server: ReturnType<typeof fakeServer>, offline: boolean) {
  server.state.offline = offline;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !offline });
}

function setup(server: ReturnType<typeof fakeServer>, idb = new IDBFactory()) {
  TestBed.resetTestingModule();
  vi.stubGlobal('fetch', server.fetch);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      { provide: OFFLINE_IDB, useValue: idb },
      { provide: API_BASE_URL, useValue: 'http://localhost' },
      { provide: OUTBOX_CHANNEL, useValue: () => null },
    ],
  });
  const devices = TestBed.inject(DeviceGroups);
  if (!devices.groups().length) devices.save({ groupId: 'g', token: TOKEN, name: 'Gita', isArchived: false });
  const outbox = TestBed.inject(Outbox);
  TestBed.tick();
  return { idb, devices, outbox, store: TestBed.inject(OutboxStore), toasts: TestBed.inject(Toasts) };
}

const input = (description: string, extra: Partial<PendingInput> = {}): PendingInput => ({
  memberId: 'anna',
  groupCurrency: 'EUR',
  request: { type: 'expense', description, date: '2026-12-01', totalCents: 1200, paidById: 'anna', splitMode: 'equal', shares: [{ memberId: 'anna' }, { memberId: 'bruno' }] },
  names: { anna: 'Anna', bruno: 'Bruno' },
  ...extra,
});

describe('Outbox', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (navigator as { onLine?: boolean }).onLine;
  });

  it('senza rete i movimenti restano sul dispositivo (anche riaprendo l\'app) e partono in ordine, una volta sola', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const first = setup(server);
    await first.outbox.add('g', input('Pane'));
    await first.outbox.add('g', input('Latte'));
    await first.outbox.add('altro', input('Di un altro gruppo'));
    await vi.waitFor(() => expect(server.state.posts).toEqual([]));
    expect(first.outbox.forGroup('g').map((i) => [i.request.description, i.seq, i.status])).toEqual([
      ['Pane', 1, 'pending'],
      ['Latte', 2, 'pending'],
    ]);

    // Riapertura dell'app con la rete: stessa IndexedDB, nuova istanza.
    setOffline(server, false);
    const t = setup(server, first.idb);
    await vi.waitFor(() => expect(server.state.posts.map((p) => p.description)).toEqual(['Pane', 'Latte']));
    await vi.waitFor(() => expect(t.outbox.items().map((i) => i.groupId)).toEqual(['altro']));
    expect(server.state.posts.every((p) => p.key && p.member === 'anna')).toBe(true);
    expect(server.state.entries.size).toBe(2);
    expect(t.toasts.items().map((x) => x.text)).toContain('2 movimenti inviati.');
    // Il gruppo che non è sul dispositivo non si invia e non si perde.
    expect(t.outbox.items().map((i) => i.groupId)).toEqual(['altro']);
  });

  it('risposta persa: il nuovo tentativo usa la stessa chiave e il server non crea un doppione', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    await t.outbox.add('g', input('Cena'));
    setOffline(server, false);
    server.state.next.push({ status: 201, afterCreate: true });
    await t.outbox.flush();
    await vi.waitFor(() => expect(server.state.posts.length).toBeGreaterThanOrEqual(1));
    await t.outbox.flush();
    await vi.waitFor(() => expect(t.outbox.forGroup('g')).toEqual([]));
    expect(server.state.posts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(server.state.posts.map((p) => p.key)).size).toBe(1);
    expect(server.state.entries.size).toBe(1);
  });

  it('un 4xx non blocca la coda; il movimento resta con l\'errore finché non viene corretto o scartato', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    const bad = await t.outbox.add('g', input('Sbagliato'));
    await t.outbox.add('g', input('Giusto'));
    setOffline(server, false);
    server.state.next.push({ status: 400, body: { title: 'Dati non validi', errors: { payerId: ['Il pagatore non esiste.'] } } });
    await t.outbox.flush();
    await vi.waitFor(() => expect(server.state.posts.map((p) => p.description)).toEqual(['Sbagliato', 'Giusto']));
    await vi.waitFor(() => expect(t.outbox.forGroup('g')).toHaveLength(1));
    expect(t.outbox.forGroup('g')[0]).toMatchObject({ id: bad.id, status: 'failed', failure: 'invalid', error: 'Il pagatore non esiste.' });

    // Riavvio: resta lì, non si reinvia da solo.
    const again = setup(server, t.idb);
    await vi.waitFor(() => expect(again.outbox.forGroup('g')).toHaveLength(1));
    await again.outbox.flush();
    expect(server.state.posts).toHaveLength(2);

    // Corretto nel form: torna in attesa e parte (stessa chiave: il server non l'aveva creato).
    await again.outbox.edit(bad.id, input('Corretto'));
    await vi.waitFor(() => expect(again.outbox.forGroup('g')).toEqual([]));
    expect(server.state.posts.at(-1)).toMatchObject({ description: 'Corretto', key: bad.id });
    expect(server.state.entries.size).toBe(2);
  });

  it('scartare toglie il movimento senza inviarlo', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    const item = await t.outbox.add('g', input('Da buttare'));
    await t.outbox.discard(item.id);
    expect(t.outbox.items()).toEqual([]);
    setOffline(server, false);
    await t.outbox.flush();
    expect(server.state.posts).toEqual([]);
  });

  it('valuta cambiata: aspetta la conferma, poi invia con la valuta nuova', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    const item = await t.outbox.add('g', input('Museo'));
    setOffline(server, false);
    server.state.currency = 'CHF';
    await t.outbox.flush();
    await vi.waitFor(() => expect(t.outbox.forGroup('g')[0]?.failure).toBe('currency'));
    expect(server.state.posts).toEqual([]);

    await t.outbox.retry(item.id, 'CHF');
    await vi.waitFor(() => expect(t.outbox.forGroup('g')).toEqual([]));
    expect(server.state.posts.map((p) => p.description)).toEqual(['Museo']);
  });

  it('link revocato: i movimenti aspettano un link nuovo senza perdersi', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    await t.outbox.add('g', input('Taxi'));
    t.devices.update('g', { invalid: true });
    TestBed.tick();
    setOffline(server, false);
    await t.outbox.flush();
    expect(server.state.posts).toEqual([]);
    expect(t.outbox.forGroup('g')).toHaveLength(1);

    // Link nuovo per lo stesso gruppo: si invia.
    t.devices.save({ groupId: 'g', token: TOKEN, name: 'Gita', isArchived: false });
    TestBed.tick();
    await vi.waitFor(() => expect(t.outbox.forGroup('g')).toEqual([]));
    expect(server.state.posts).toHaveLength(1);
  });

  it('togliere il gruppo dal dispositivo elimina solo i suoi movimenti da inviare', async () => {
    const server = fakeServer();
    setOffline(server, true);
    const t = setup(server);
    await t.outbox.add('g', input('Uno'));
    await t.outbox.add('altro', input('Due'));
    await t.outbox.clearGroup('g');
    expect((await t.store.all()).map((i) => i.groupId)).toEqual(['altro']);
  });
});
