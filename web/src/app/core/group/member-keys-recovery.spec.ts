import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import createClient from 'openapi-fetch';
import type { paths } from '../../api/schema';
import { NameProtection } from '../../shared/name-protection';
import { API_BASE_URL, ApiStatus, GroupApi, MEMBER_HEADER, MEMBER_KEY_HEADER, NEW_MEMBER_KEY_HEADER, groupAuthMiddleware, unwrap } from '../http/api';
import { Connectivity } from '../http/connectivity';
import { DeviceGroups, GROUPS_KEY, memberKeyOf, readGroups } from './device-groups';
import { isMemberKey } from './link';
import { MemberKeys } from './member-keys';
import { OFFLINE_IDB } from '../offline/offline-store';
import { GroupSession } from './session';
import { Confirm, Toasts } from '../ui/ui';

// Nome protetto: i casi storti. Risposta persa mentre si registra la chiave, richieste partite prima della
// protezione, chiave non più valida, elenco dei dispositivi non aggiornato.

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const ANNA = '019b0000-0000-7000-8000-00000000000a';
const BRUNO = '019b0000-0000-7000-8000-00000000000b';
const KEY = 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk_-';
const OTHER_KEY = 'ooooooooooooooooooooooooooooooooooooooooo_-';
const LINK_KEY = 'LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL-_';

interface FakeDevice {
  id: string;
  key: string;
  label: string | null;
}

/** Finto server con le stesse regole di quello vero su chiavi, link personali e richieste ripetute. */
function fakeServer() {
  const names: Record<string, string> = { [ANNA]: 'Anna', [BRUNO]: 'Bruno' };
  const devices: Record<string, FakeDevice[]> = { [ANNA]: [], [BRUNO]: [] };
  const links: Record<string, string[]> = { [ANNA]: [], [BRUNO]: [] };
  const requests: { method: string; path: string; member: string | null; key: string | null; newKey: string | null }[] = [];
  const control = {
    /** Le prossime registrazioni arrivano al server, ma la risposta si perde. */
    loseResponses: 0,
    /** Le prossime richieste non arrivano nemmeno al server. */
    dropRequests: 0,
    /** Limite dei tentativi falliti superato: la chiave sbagliata riceve 429 (con il code). */
    limited: false,
    /** Percorso le cui richieste restano in sospeso finché non si chiama release(). */
    hold: null as string | null,
  };
  const waiting: (() => void)[] = [];
  let nextId = 1;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const dto = (id: string) => ({ id, name: names[id], isArchived: false, createdAt: '2026-12-01T10:00:00Z', isProtected: devices[id].length > 0 });
  const add = (memberId: string, key: string, label: string | null = null) => {
    const d = { id: `dev-${nextId++}`, key, label };
    devices[memberId].push(d);
    return d;
  };

  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const req = input as Request;
    const url = new URL(req.url);
    const memberId = req.headers.get(MEMBER_HEADER);
    const key = req.headers.get(MEMBER_KEY_HEADER);
    const newKey = req.headers.get(NEW_MEMBER_KEY_HEADER);
    requests.push({ method: req.method, path: url.pathname, member: memberId, key, newKey });
    if (control.hold === url.pathname) await new Promise<void>((resolve) => waiting.push(resolve));
    if (control.dropRequests > 0) {
      control.dropRequests--;
      throw new TypeError('Failed to fetch');
    }
    if (req.headers.get('Authorization') !== `Bearer ${TOKEN}`) return json({ title: 'Non autorizzato' }, 401);

    if (memberId && !(memberId in devices)) return json({ title: 'Membro inesistente' }, 400);
    if (memberId && (devices[memberId].length || key)) {
      if (!key) return json({ title: 'Nome protetto.', code: 'member_key_required' }, 403);
      if (!devices[memberId].some((d) => d.key === key)) {
        return control.limited
          ? json({ title: 'Troppi tentativi.', code: 'member_key_invalid' }, 429)
          : json({ title: 'Chiave non valida.', code: 'member_key_invalid' }, 403);
      }
    }
    const verified = (id: string) => memberId === id && !!key;

    const keysPath = /^\/api\/members\/([^/]+)\/keys(?:\/([^/]+))?$/.exec(url.pathname);
    if (keysPath) {
      const target = keysPath[1];
      if (!(target in devices)) return json({ title: 'Non trovato' }, 404);
      const current = (d: FakeDevice) => ({ id: d.id, kind: 'device', label: d.label, createdAt: '2026-12-06T10:00:00Z', lastUsedAt: null, expiresAt: null, isCurrent: d.key === key });
      if (req.method === 'GET') {
        if (!devices[target].length) return json([]);
        if (!verified(target)) return json({ title: 'Nome protetto.', code: 'member_key_required' }, 403);
        return json([
          ...devices[target].map(current),
          ...links[target].map((_, i) => ({ id: `link-${i}`, kind: 'link', label: null, createdAt: '2026-12-06T10:00:00Z', lastUsedAt: null, expiresAt: '2026-12-13T10:00:00Z', isCurrent: false })),
        ]);
      }
      if (req.method === 'DELETE') {
        if (!verified(target)) return json({ title: 'Nome protetto.', code: 'member_key_required' }, 403);
        if (!devices[target].some((d) => d.id === keysPath[2])) return json({ title: 'Non trovato' }, 404);
        devices[target] = devices[target].filter((d) => d.id !== keysPath[2]);
        if (!devices[target].length) links[target] = [];
        return new Response(null, { status: 204 });
      }
      if (!newKey) return json({ title: 'Manca la chiave' }, 400);
      const body = (await req.json()) as { kind?: string; label?: string | null };
      let status = 201;
      let saved: FakeDevice | undefined;
      if (body.kind === 'link') {
        if (!verified(target)) return json({ title: 'Nome protetto.', code: 'member_key_required' }, 403);
        links[target].push(newKey);
      } else if ((saved = devices[target].find((d) => d.key === newKey))) {
        status = 200; // stessa chiave già registrata: richiesta ripetuta dopo una risposta persa
      } else {
        if (devices[target].length && !verified(target)) {
          if (memberId || !key) return json({ title: 'Nome già protetto.', code: 'member_key_required' }, 403);
          if (!links[target].includes(key)) return json({ title: 'Link personale già usato o scaduto.', code: 'member_key_invalid' }, 403);
          links[target] = links[target].filter((k) => k !== key);
        }
        saved = add(target, newKey, body.label ?? null);
      }
      if (control.loseResponses > 0) {
        control.loseResponses--;
        throw new TypeError('Failed to fetch');
      }
      return json(saved ? { ...current(saved), isCurrent: true } : { id: 'link-new', kind: 'link', label: null, createdAt: '', lastUsedAt: null, expiresAt: '', isCurrent: false }, status);
    }
    switch (url.pathname) {
      case '/api/me':
        return json({ group: { id: 'g1', name: 'Montagna', currency: 'EUR', isArchived: false }, member: memberId ? dto(memberId) : null });
      case '/api/members':
        return json([dto(ANNA), dto(BRUNO)]);
      case '/api/balances':
        return json({ balances: [] });
      default:
        return json({}, 404);
    }
  };
  return {
    fetch,
    devices,
    links,
    requests,
    control,
    add,
    release: () => waiting.splice(0).forEach((resolve) => resolve()),
    held: () => waiting.length,
  };
}

function setup(server: ReturnType<typeof fakeServer>, fresh = true) {
  TestBed.resetTestingModule();
  vi.stubGlobal('fetch', server.fetch);
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: '**', children: [] }]), { provide: OFFLINE_IDB, useValue: new IDBFactory() }, { provide: API_BASE_URL, useValue: 'http://localhost' }],
  });
  const devices = TestBed.inject(DeviceGroups);
  if (fresh) devices.save({ groupId: 'g1', token: TOKEN, name: 'Montagna', isArchived: false });
  const router = TestBed.inject(Router);
  return {
    devices,
    router,
    navigate: vi.spyOn(router, 'navigateByUrl'),
    session: TestBed.inject(GroupSession),
    keys: TestBed.inject(MemberKeys),
    api: TestBed.inject(GroupApi),
    status: TestBed.inject(ApiStatus),
    toasts: TestBed.inject(Toasts),
  };
}

/** Lascia finire richieste ed effect in corso. */
async function settle(check: () => boolean = () => true): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    TestBed.tick();
    if (i >= 3 && check()) return;
  }
  throw new Error('La condizione attesa non si è verificata.');
}

describe('nome protetto: risposta persa mentre si registra la chiave', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('proteggere: la chiave è salvata come "in attesa" prima della richiesta e il secondo tentativo riusa la stessa', async () => {
    const server = fakeServer();
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();

    server.control.loseResponses = 1;
    await expect(t.keys.protect('Telefono')).rejects.toMatchObject({ status: 0 });
    // Il server l'ha registrata: il nome è protetto da una chiave che il dispositivo deve avere ancora.
    expect(server.devices[ANNA]).toHaveLength(1);
    const registered = server.devices[ANNA][0].key;
    expect(readGroups(localStorage)[0].pendingKeys).toEqual({ [ANNA]: registered });
    expect(memberKeyOf(t.devices.active())).toBeNull();

    await t.keys.protect('Telefono');
    expect(server.devices[ANNA]).toHaveLength(1);
    expect(memberKeyOf(t.devices.active())).toBe(registered);
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('pendingKeys');
    // Con la chiave promossa il nome si usa come sempre.
    await t.session.refresh();
    expect(t.session.selfProtected()).toBe(true);
    expect(t.navigate).not.toHaveBeenCalledWith('/chi-sei');
  });

  it('proteggere: la richiesta che non arriva al server lascia la chiave in attesa, e il tentativo dopo usa quella', async () => {
    const server = fakeServer();
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();

    server.control.dropRequests = 1;
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 0 });
    const pending = readGroups(localStorage)[0].pendingKeys?.[ANNA];
    expect(isMemberKey(pending ?? '')).toBe(true);
    expect(server.devices[ANNA]).toEqual([]);

    await t.keys.protect('');
    expect(server.devices[ANNA].map((d) => d.key)).toEqual([pending]);
    expect(memberKeyOf(t.devices.active())).toBe(pending);
  });

  it('un rifiuto definitivo (4xx) scarta la chiave in attesa; il limite delle richieste no', async () => {
    const server = fakeServer();
    server.add(ANNA, OTHER_KEY); // protetto da un altro dispositivo
    const t = setup(server);
    t.devices.update('g1', { memberId: BRUNO, whoChosen: true });
    await t.session.ensureLoaded();
    t.devices.update('g1', { memberId: ANNA });
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 403 });
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('pendingKeys');
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('memberKeys');
  });

  it('riapertura dell\'app con una chiave in attesa che il server ha registrato: viene riconosciuta e promossa', async () => {
    const server = fakeServer();
    let t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    server.control.loseResponses = 1;
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 0 });
    const registered = server.devices[ANNA][0].key;

    // App chiusa e riaperta: resta solo localStorage.
    t = setup(server, false);
    await t.session.ensureLoaded();
    await settle();
    expect(memberKeyOf(t.devices.active())).toBe(registered);
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('pendingKeys');
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(t.session.self()?.name).toBe('Anna');
    expect(t.session.selfProtected()).toBe(true);
    expect(t.session.whoRejected()).toBeNull();
    expect(t.navigate).not.toHaveBeenCalledWith('/chi-sei');
    // La chiave in attesa non è mai finita in un URL.
    expect(server.requests.every((r) => !r.path.includes(registered))).toBe(true);
  });

  it('riapertura con una chiave in attesa che il server non ha mai visto: scartata, il nome resta libero e scelto', async () => {
    const server = fakeServer();
    let t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    server.control.dropRequests = 1;
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 0 });

    t = setup(server, false);
    await t.session.ensureLoaded();
    await settle();
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('pendingKeys');
    expect(memberKeyOf(t.devices.active())).toBeNull();
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(t.session.self()?.isProtected).toBe(false);
    expect(server.devices[ANNA]).toEqual([]);
  });

  it('riapertura senza rete: la chiave in attesa resta, per la volta dopo', async () => {
    const server = fakeServer();
    let t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    server.control.loseResponses = 1;
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 0 });
    const registered = server.devices[ANNA][0].key;

    t = setup(server, false);
    server.control.dropRequests = 99;
    await t.session.ensureLoaded().catch(() => undefined);
    await settle();
    expect(readGroups(localStorage)[0].pendingKeys).toEqual({ [ANNA]: registered });
    expect(t.devices.active()?.memberId).toBe(ANNA);

    server.control.dropRequests = 0;
    await t.session.refresh();
    expect(memberKeyOf(t.devices.active())).toBe(registered);
    expect(t.session.selfProtected()).toBe(true);
  });

  it('link personale: risposta persa dopo che il link è stato consumato, il nuovo tentativo riusa la stessa chiave', async () => {
    const server = fakeServer();
    server.add(ANNA, OTHER_KEY);
    server.links[ANNA] = [LINK_KEY];
    const t = setup(server);

    server.control.loseResponses = 1;
    await expect(t.keys.redeem({ groupId: 'g1', token: TOKEN }, { memberId: ANNA, key: LINK_KEY })).rejects.toMatchObject({ status: 0 });
    expect(server.links[ANNA]).toEqual([]); // il link monouso è già andato
    const registered = server.devices[ANNA][1].key;
    expect(readGroups(localStorage)[0].pendingKeys).toEqual({ [ANNA]: registered });

    await t.keys.redeem({ groupId: 'g1', token: TOKEN }, { memberId: ANNA, key: LINK_KEY });
    expect(server.devices[ANNA]).toHaveLength(2);
    expect(memberKeyOf(t.devices.active(), ANNA)).toBe(registered);
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('pendingKeys');
  });

  it('link personale: risposta persa e app riaperta senza il link, si entra comunque con quel nome', async () => {
    const server = fakeServer();
    server.add(ANNA, OTHER_KEY);
    server.links[ANNA] = [LINK_KEY];
    let t = setup(server);
    server.control.loseResponses = 1;
    await expect(t.keys.redeem({ groupId: 'g1', token: TOKEN }, { memberId: ANNA, key: LINK_KEY })).rejects.toMatchObject({ status: 0 });
    const registered = server.devices[ANNA][1].key;

    t = setup(server, false);
    await t.session.ensureLoaded();
    await settle();
    expect(memberKeyOf(t.devices.active(), ANNA)).toBe(registered);
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(t.session.self()?.name).toBe('Anna');
  });
});

describe('nome protetto: richieste rifiutate', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('una richiesta partita senza chiave prima della protezione non fa eliminare la chiave appena salvata', async () => {
    const server = fakeServer();
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();

    server.control.hold = '/api/balances';
    const slow = unwrap(t.api.client.GET('/api/balances')); // parte senza chiave: il nome non è ancora protetto
    await settle(() => server.held() === 1);
    server.control.hold = null;
    await t.keys.protect('');
    const key = memberKeyOf(t.devices.active());
    expect(key).not.toBeNull();

    server.release(); // il server la valuta adesso: nome protetto, nessuna chiave
    await expect(slow).rejects.toMatchObject({ status: 403, code: 'member_key_required' });
    await settle();
    expect(memberKeyOf(t.devices.active())).toBe(key);
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(t.session.whoRejected()).toBeNull();
    expect(t.navigate).not.toHaveBeenCalledWith('/chi-sei');
    // La stessa richiesta, rifatta adesso, passa.
    await expect(unwrap(t.api.client.GET('/api/balances'))).resolves.toEqual({ balances: [] });
  });

  it('nome protetto da un\'altra scheda dello stesso browser: la chiave è in localStorage, non si scarta nulla', async () => {
    const server = fakeServer();
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    const version = t.session.version();

    // L'altra scheda protegge il nome e scrive la chiave in localStorage; l'evento storage non è ancora arrivato.
    server.add(ANNA, KEY);
    const stored = JSON.parse(localStorage.getItem(GROUPS_KEY)!) as Record<string, unknown>[];
    stored[0]['memberKeys'] = { [ANNA]: KEY };
    localStorage.setItem(GROUPS_KEY, JSON.stringify(stored));

    await expect(unwrap(t.api.client.GET('/api/balances'))).rejects.toMatchObject({ status: 403, code: 'member_key_required' });
    await settle();
    expect(memberKeyOf(t.devices.active())).toBe(KEY);
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(t.navigate).not.toHaveBeenCalledWith('/chi-sei');
    // Le pagine rifanno le loro richieste, stavolta con la chiave.
    expect(t.session.version()).toBeGreaterThan(version);
    expect(t.session.selfProtected()).toBe(true);
  });

  it('403 su /api/me durante il caricamento: si torna a "Chi sei?", non si resta sulla pagina come ospite', async () => {
    const server = fakeServer();
    server.add(ANNA, KEY);
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    await t.session.ensureLoaded();
    expect(t.session.selfProtected()).toBe(true);
    t.navigate.mockClear();

    server.devices[ANNA] = []; // azzerata dall'amministrazione
    await t.session.refresh();
    await settle();
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(t.session.whoRejected()).toEqual({ name: 'Anna', hadKey: true });
    expect(t.navigate).toHaveBeenCalledWith('/chi-sei');
  });

  it('chiave non più valida oltre il limite dei tentativi: il 429 con il code fa tornare a "Chi sei?", senza attese', async () => {
    const server = fakeServer();
    server.add(ANNA, OTHER_KEY); // questo dispositivo è stato tolto dall'elenco: resta solo l'altro
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    server.control.limited = true;

    await expect(unwrap(t.api.client.GET('/api/balances'))).rejects.toMatchObject({ status: 429, code: 'member_key_invalid' });
    await settle();
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain(KEY);
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(t.session.whoRejected()).toMatchObject({ hadKey: true });
    expect(t.navigate).toHaveBeenCalledWith('/chi-sei');
    expect(t.status.rateLimitedUntil()).toBeNull();
    // Da ospite il gruppo si apre: nessuna richiesta porta più la chiave rifiutata.
    const before = server.requests.length;
    await t.session.refresh();
    expect(t.session.loadState()).toBe('loaded');
    expect(server.requests.slice(before).every((r) => r.key === null && r.member === null)).toBe(true);
  });

  it('il middleware segnala il 429 con il code come chiave rifiutata; un 429 qualsiasi resta un\'attesa', async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '30' } });
    const run = async (body: unknown) => {
      const rejected: unknown[] = [];
      const waits: number[] = [];
      const client = createClient<paths>({ baseUrl: 'http://localhost', fetch: async () => json(429, body) });
      client.use(
        groupAuthMiddleware(() => ({ token: 'tok', memberId: ANNA, memberKey: KEY }), {
          unauthorized: () => undefined,
          rateLimited: (s) => waits.push(s),
          memberRejected: (r, key) => rejected.push({ ...r, key }),
        }),
      );
      await client.GET('/api/me');
      return { rejected, waits };
    };
    expect(await run({ title: 'Troppi tentativi.', code: 'member_key_invalid' })).toEqual({
      rejected: [{ token: 'tok', memberId: ANNA, hadKey: true, key: KEY }],
      waits: [],
    });
    expect(await run({ title: 'Troppe richieste.' })).toEqual({ rejected: [], waits: [30] });
  });
});

describe('nome protetto: chiave già sul dispositivo all\'apertura di un link personale', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('accepts dice se il server riconosce ancora la chiave, senza toccare "Chi sei?"', async () => {
    const server = fakeServer();
    server.add(ANNA, KEY);
    const t = setup(server);
    t.devices.setMemberKey('g1', ANNA, KEY);
    const group = { groupId: 'g1', token: TOKEN };
    expect(await t.keys.accepts(group, ANNA, KEY)).toBe(true);
    const check = server.requests.at(-1)!;
    expect(check).toMatchObject({ method: 'GET', member: ANNA, key: KEY });

    server.devices[ANNA] = [{ id: 'dev-x', key: OTHER_KEY, label: null }]; // azzerata e protetta di nuovo altrove
    expect(await t.keys.accepts(group, ANNA, KEY)).toBe(false);
    server.control.dropRequests = 1;
    await expect(t.keys.accepts(group, ANNA, KEY)).rejects.toMatchObject({ status: 0 });
  });
});

describe('riquadro "Nome protetto"', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  async function mount(server: ReturnType<typeof fakeServer>) {
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    await t.session.ensureLoaded();
    const fixture = TestBed.createComponent(NameProtection);
    const el = fixture.nativeElement as HTMLElement;
    const render = async (check: () => boolean = () => true) => {
      await settle(() => {
        fixture.detectChanges();
        return check();
      });
    };
    const button = (text: string) => [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').includes(text));
    await render(() => el.querySelectorAll('.list__item').length > 0);
    return { ...t, fixture, el, render, button, confirm: TestBed.inject(Confirm), connectivity: TestBed.inject(Connectivity) };
  }

  it('il link personale appena creato resta visibile quando la rete va e viene', async () => {
    const server = fakeServer();
    server.add(ANNA, KEY, 'Telefono');
    const t = await mount(server);
    const link = () => t.el.querySelector<HTMLInputElement>('[data-testid="personal-link"]');

    t.button('Usa il mio nome su un altro dispositivo')!.click();
    await t.render(() => link() !== null);
    const url = link()!.value;
    expect(url).toContain(`/g#${TOKEN}.${ANNA}.`);

    t.connectivity.failed();
    await t.render();
    expect(link()?.value).toBe(url);
    t.connectivity.reached();
    await t.render();
    expect(link()?.value).toBe(url);

    // Cambiando "Chi sei?" il link sparisce: riguardava quel nome.
    t.session.chooseMember(null);
    await t.render(() => link() === null);
  });

  it('togliere questo dispositivo quando l\'altro non c\'è più: è l\'ultimo, lo dice la conferma e il nome resta scelto', async () => {
    const server = fakeServer();
    server.add(ANNA, KEY, 'Telefono');
    const tablet = server.add(ANNA, OTHER_KEY, 'Tablet');
    const t = await mount(server);
    expect(t.el.querySelectorAll('.list__item')).toHaveLength(2);
    // Il tablet viene tolto da un'altra parte: l'elenco mostrato qui è vecchio.
    server.devices[ANNA] = server.devices[ANNA].filter((d) => d.id !== tablet.id);
    t.navigate.mockClear();

    t.button('Togli questo dispositivo')!.click();
    await t.render(() => t.confirm.pending() !== null);
    expect(t.confirm.pending()?.title).toBe('Togliere la protezione da «Anna»?');
    t.confirm.close(true);
    await t.render(() => t.toasts.items().length > 0);

    expect(t.toasts.items().at(-1)?.text).toBe('Protezione tolta da «Anna».');
    expect(server.devices[ANNA]).toEqual([]);
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, whoChosen: true });
    expect(memberKeyOf(t.devices.active())).toBeNull();
    expect(t.session.self()?.isProtected).toBe(false);
    expect(t.session.whoRejected()).toBeNull();
    expect(t.navigate).not.toHaveBeenCalledWith('/chi-sei');
  });

  it('togliere questo dispositivo quando nel frattempo ne è arrivato un altro: il nome resta protetto e si torna a "Chi sei?"', async () => {
    const server = fakeServer();
    server.add(ANNA, KEY, 'Telefono');
    const t = await mount(server);
    expect(t.el.querySelectorAll('.list__item')).toHaveLength(1);
    server.add(ANNA, OTHER_KEY, 'Tablet'); // aggiunto con un link personale, dopo che l'elenco era stato caricato
    t.navigate.mockClear();

    t.button('Togli questo dispositivo')!.click();
    await t.render(() => t.confirm.pending() !== null);
    expect(t.confirm.pending()?.title).toBe('Togliere questo dispositivo?');
    t.confirm.close(true);
    await t.render(() => t.navigate.mock.calls.length > 0);

    expect(server.devices[ANNA].map((d) => d.key)).toEqual([OTHER_KEY]);
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(t.session.whoNotice()).toBe('Questo dispositivo non usa più il nome «Anna». Scegli chi sei.');
    expect(t.session.whoRejected()).toBeNull();
    expect(t.navigate).toHaveBeenCalledWith('/chi-sei');
    expect(t.toasts.items().map((x) => x.text)).not.toContain('Protezione tolta da «Anna».');
  });
});
