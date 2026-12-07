import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import createClient from 'openapi-fetch';
import type { paths } from '../../api/schema';
import { API_BASE_URL, GroupApi, MEMBER_HEADER, MEMBER_KEY_HEADER, NEW_MEMBER_KEY_HEADER, type RejectedMember, groupAuthMiddleware, unwrap } from '../http/api';
import { DeviceGroups, GROUPS_KEY, memberKeyOf, readGroups } from './device-groups';
import { consumeLinkToken, isMemberKey, parseLinkFragment, parsePastedLink, personalLinkUrl } from './link';
import { MemberKeys, canUseMember, generateMemberKey } from './member-keys';
import { OFFLINE_IDB, OfflineStore } from '../offline/offline-store';
import { OfflineSync } from '../offline/offline-sync';
import { GroupSession } from './session';

// Nome protetto da una chiave del dispositivo: chiave, link personale, stato locale e reazione ai rifiuti.

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const ANNA = '019b0000-0000-7000-8000-00000000000a';
const BRUNO = '019b0000-0000-7000-8000-00000000000b';
const KEY = 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk_-';
const LINK_KEY = 'LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL-_';

describe('generateMemberKey', () => {
  it('genera 256 bit casuali in base64url senza padding (43 caratteri)', () => {
    const asked: number[] = [];
    const random = {
      getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
        const bytes = array as unknown as Uint8Array;
        asked.push(bytes.length);
        bytes.fill(0xfb);
        bytes[31] = 0xff;
        return array;
      },
    };
    const key = generateMemberKey(random);
    expect(asked).toEqual([32]);
    expect(key).toHaveLength(43);
    expect(isMemberKey(key)).toBe(true);
    // 0xfb 0xfb 0xfb → "-_v7" in base64url: niente "+", "/" o "=".
    expect(key.startsWith('-_v7')).toBe(true);
    expect(key).not.toMatch(/[+/=]/);
  });

  it('con il generatore del browser ogni chiave è diversa', () => {
    const keys = new Set(Array.from({ length: 50 }, () => generateMemberKey()));
    expect(keys.size).toBe(50);
    for (const k of keys) expect(isMemberKey(k)).toBe(true);
  });
});

describe('link personale', () => {
  beforeEach(() => localStorage.clear());

  it('ha in coda al link del gruppo il membro e la chiave monouso', () => {
    const url = personalLinkUrl('https://conti.example.org', TOKEN, ANNA, LINK_KEY);
    expect(url).toBe(`https://conti.example.org/g#${TOKEN}.${ANNA}.${LINK_KEY}`);
    expect(parsePastedLink(url)).toEqual({ token: TOKEN, personal: { memberId: ANNA, key: LINK_KEY } });
  });

  it('il link del gruppo senza coda resta quello di sempre', () => {
    expect(parseLinkFragment(TOKEN)).toEqual({ token: TOKEN });
    expect(parseLinkFragment(TOKEN).personal).toBeUndefined();
    expect(parsePastedLink(`https://conti.example.org/g#${TOKEN}`)).toEqual({ token: TOKEN });
  });

  it('si legge dal fragment, incollato per intero o solo dopo il #, e sparisce dalla barra', () => {
    const fragment = `${TOKEN}.${ANNA.toUpperCase()}.${LINK_KEY}`;
    const expected = { token: TOKEN, personal: { memberId: ANNA, key: LINK_KEY } };
    const calls: string[] = [];
    const history = { replaceState: (_: unknown, __: string, url?: string | URL | null) => calls.push(String(url)) };
    expect(consumeLinkToken({ pathname: '/g', hash: `#${fragment}` }, history, localStorage)).toEqual(expected);
    expect(calls).toEqual(['/g']);
    expect(parsePastedLink(` conti.example.org/g/#${fragment} `)).toEqual(expected);
    expect(parsePastedLink(fragment)).toEqual(expected);
  });

  it('una coda incompleta o sbagliata rende il link non valido, non un link del gruppo', () => {
    for (const bad of [
      `${TOKEN}.${ANNA}`,
      `${TOKEN}.${ANNA}.`,
      `${TOKEN}.${ANNA}.corta`,
      `${TOKEN}.non-un-id.${LINK_KEY}`,
      `${TOKEN}.${ANNA}.${LINK_KEY}.altro`,
      `.${ANNA}.${LINK_KEY}`,
      `${TOKEN}..${LINK_KEY}`,
    ]) {
      expect(parseLinkFragment(bad)).toEqual({ token: null });
      expect(parsePastedLink(`https://conti.example.org/g#${bad}`)).toEqual({ token: null });
    }
    expect(parsePastedLink(`https://conti.example.org/movimenti#${TOKEN}.${ANNA}.${LINK_KEY}`)).toEqual({ token: null });
  });
});

describe('chiavi salvate sul dispositivo', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('stanno in localStorage accanto al token, per membro, e restano quando si cambia "Chi sei?"', () => {
    const devices = TestBed.inject(DeviceGroups);
    devices.save({ groupId: 'g1', token: TOKEN, name: 'Uno', isArchived: false });
    devices.update('g1', { memberId: ANNA, whoChosen: true });
    devices.setMemberKey('g1', ANNA, KEY);
    expect(memberKeyOf(devices.active())).toBe(KEY);
    expect(readGroups(localStorage)[0].memberKeys).toEqual({ [ANNA]: KEY });

    // "Sto solo guardando" e poi di nuovo il proprio nome: la chiave c'è ancora.
    devices.update('g1', { memberId: null });
    expect(memberKeyOf(devices.active())).toBeNull();
    expect(memberKeyOf(devices.active(), ANNA)).toBe(KEY);
    expect(memberKeyOf(devices.active(), BRUNO)).toBeNull();

    // Link nuovo dopo una rotazione: stesso gruppo, la chiave resta.
    devices.save({ groupId: 'g1', token: 'token-nuovo-0123456789', name: 'Uno', isArchived: false });
    expect(memberKeyOf(devices.active(), ANNA)).toBe(KEY);

    devices.setMemberKey('g1', ANNA, null);
    expect(memberKeyOf(devices.active(), ANNA)).toBeNull();
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('memberKeys');
  });

  it('rimuovendo il gruppo dal dispositivo si elimina anche la chiave', () => {
    const devices = TestBed.inject(DeviceGroups);
    devices.save({ groupId: 'g1', token: TOKEN, name: 'Uno', isArchived: false });
    devices.setMemberKey('g1', ANNA, KEY);
    expect(localStorage.getItem(GROUPS_KEY)).toContain(KEY);
    devices.remove('g1');
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain(KEY);
    expect(devices.groups()).toEqual([]);
  });

  it('scarta le chiavi corrotte lette da localStorage', () => {
    const base = { groupId: 'g', token: 't', name: 'N', memberId: null };
    localStorage.setItem(
      GROUPS_KEY,
      JSON.stringify([
        { ...base, memberKeys: { [ANNA]: KEY, [BRUNO]: 'corta', 'non-un-id': KEY, x: 3 } },
        { ...base, groupId: 'h', memberKeys: 'testo' },
        { ...base, groupId: 'i', memberKeys: [KEY] },
      ]),
    );
    const groups = readGroups(localStorage);
    expect(groups[0].memberKeys).toEqual({ [ANNA]: KEY });
    expect(groups[1].memberKeys).toBeUndefined();
    expect(groups[2].memberKeys).toBeUndefined();
  });

  it('un nome protetto si può scegliere solo con la sua chiave sul dispositivo', () => {
    const group = { memberKeys: { [ANNA]: KEY } };
    expect(canUseMember(group, { id: ANNA, isProtected: true })).toBe(true);
    expect(canUseMember(group, { id: BRUNO, isProtected: true })).toBe(false);
    expect(canUseMember(group, { id: BRUNO, isProtected: false })).toBe(true);
    expect(canUseMember(null, { id: BRUNO })).toBe(true);
    expect(canUseMember(null, { id: ANNA, isProtected: true })).toBe(false);
  });
});

describe('groupAuthMiddleware e chiave del membro', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/problem+json' } });

  function clientWith(responder: (req: Request) => Response, credentials: { token: string; memberId: string | null; memberKey?: string | null }) {
    const seen: Request[] = [];
    const rejected: RejectedMember[] = [];
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: async (req: Request) => {
        seen.push(req);
        return responder(req);
      },
    });
    client.use(groupAuthMiddleware(() => credentials, { unauthorized: () => undefined, rateLimited: () => undefined, memberRejected: (r) => rejected.push(r) }));
    return { client, seen, rejected };
  }

  it('manda la chiave solo in un header, insieme al membro; mai nell\'URL', async () => {
    const t = clientWith(() => json(200, {}), { token: 'tok', memberId: ANNA, memberKey: KEY });
    await t.client.GET('/api/me');
    expect(t.seen[0].headers.get(MEMBER_HEADER)).toBe(ANNA);
    expect(t.seen[0].headers.get(MEMBER_KEY_HEADER)).toBe(KEY);
    expect(t.seen[0].url).not.toContain(KEY);
  });

  it('senza membro scelto, o con un token esplicito, non manda la chiave', async () => {
    const guest = clientWith(() => json(200, {}), { token: 'tok', memberId: null, memberKey: KEY });
    await guest.client.GET('/api/me');
    expect(guest.seen[0].headers.has(MEMBER_KEY_HEADER)).toBe(false);

    const other = clientWith(() => json(200, {}), { token: 'tok', memberId: ANNA, memberKey: KEY });
    await other.client.GET('/api/me', { headers: { Authorization: 'Bearer altro' } });
    expect(other.seen[0].headers.has(MEMBER_HEADER)).toBe(false);
    expect(other.seen[0].headers.has(MEMBER_KEY_HEADER)).toBe(false);
  });

  it('403 con il code di nome protetto segnala il membro rifiutato; il messaggio resta leggibile', async () => {
    const withKey = clientWith(() => json(403, { title: 'La chiave non vale più.', code: 'member_key_invalid' }), { token: 'tok', memberId: ANNA, memberKey: KEY });
    await expect(unwrap(withKey.client.GET('/api/me'))).rejects.toMatchObject({ status: 403, code: 'member_key_invalid', message: 'La chiave non vale più.' });
    expect(withKey.rejected).toEqual([{ token: 'tok', memberId: ANNA, hadKey: true }]);

    const noKey = clientWith(() => json(403, { title: 'Nome protetto.', code: 'member_key_required' }), { token: 'tok', memberId: ANNA });
    await expect(unwrap(noKey.client.GET('/api/me'))).rejects.toMatchObject({ status: 403, code: 'member_key_required' });
    expect(noKey.rejected).toEqual([{ token: 'tok', memberId: ANNA, hadKey: false }]);
  });

  it('gli altri 403 (es. membro protetto da non modificare) non toccano "Chi sei?"', async () => {
    const t = clientWith(() => json(403, { title: 'Questo nome è protetto.', code: 'member_protected' }), { token: 'tok', memberId: ANNA, memberKey: KEY });
    await expect(unwrap(t.client.GET('/api/me'))).rejects.toMatchObject({ status: 403, code: 'member_protected' });
    const plain = clientWith(() => new Response('no', { status: 403 }), { token: 'tok', memberId: ANNA });
    await plain.client.GET('/api/me');
    expect([...t.rejected, ...plain.rejected]).toEqual([]);
  });
});

// --- Sessione con un finto server -----------------------------------------------------------------

interface FakeMember {
  id: string;
  name: string;
  /** Hash non serve: il finto server confronta le chiavi in chiaro. */
  deviceKeys: string[];
  linkKeys: string[];
}

function fakeServer(members: FakeMember[]) {
  const state = { requests: [] as { method: string; path: string; member: string | null; key: string | null; newKey: string | null; url: string }[] };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const dto = (m: FakeMember) => ({ id: m.id, name: m.name, isArchived: false, createdAt: '2026-12-01T10:00:00Z', isProtected: m.deviceKeys.length > 0 });
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const req = input as Request;
    const url = new URL(req.url);
    const memberId = req.headers.get(MEMBER_HEADER);
    const key = req.headers.get(MEMBER_KEY_HEADER);
    const newKey = req.headers.get(NEW_MEMBER_KEY_HEADER);
    state.requests.push({ method: req.method, path: url.pathname, member: memberId, key, newKey, url: req.url });
    if (req.headers.get('Authorization') !== `Bearer ${TOKEN}`) return json({ title: 'Non autorizzato' }, 401);

    const actor = memberId ? members.find((m) => m.id === memberId) : undefined;
    if (memberId && !actor) return json({ title: 'Membro inesistente' }, 400);
    if (actor && (actor.deviceKeys.length || key)) {
      if (!key) return json({ title: 'Nome protetto.', code: 'member_key_required' }, 403);
      if (!actor.deviceKeys.includes(key)) return json({ title: 'Chiave non valida.', code: 'member_key_invalid' }, 403);
    }

    const keys = /^\/api\/members\/([^/]+)\/keys$/.exec(url.pathname);
    if (keys && req.method === 'POST') {
      const target = members.find((m) => m.id === keys[1]);
      if (!target || !newKey) return json({ title: 'Non trovato' }, 404);
      const body = (await req.json()) as { kind?: string };
      const self = actor?.id === target.id && !!key;
      if (target.deviceKeys.length && !self) {
        if (actor || !key || !target.linkKeys.includes(key)) return json({ title: 'Questo link personale è già stato usato o è scaduto: fattene dare uno nuovo.', code: 'member_key_invalid' }, 403);
        target.linkKeys = target.linkKeys.filter((k) => k !== key);
      }
      if (body.kind === 'link') target.linkKeys.push(newKey);
      else target.deviceKeys.push(newKey);
      return json({ id: 'k1', kind: body.kind ?? 'device', label: null, createdAt: '2026-12-06T10:00:00Z', lastUsedAt: null, expiresAt: null, isCurrent: true }, 201);
    }
    switch (url.pathname) {
      case '/api/me':
        return json({ group: { id: 'g1', name: 'Montagna', currency: 'EUR', isArchived: false }, member: actor ? dto(actor) : null });
      case '/api/members':
        return json(members.map(dto));
      case '/api/balances':
        return json({ balances: [] });
      case '/api/settlements':
        return json([]);
      case '/api/audit':
      case '/api/entries':
        return json({ items: [], page: 1, pageSize: 500, totalCount: 0 });
      default:
        return json({}, 404);
    }
  };
  return { state, fetch, members };
}

function setup(server: ReturnType<typeof fakeServer>) {
  TestBed.resetTestingModule();
  vi.stubGlobal('fetch', server.fetch);
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: '**', children: [] }]), { provide: OFFLINE_IDB, useValue: new IDBFactory() }, { provide: API_BASE_URL, useValue: 'http://localhost' }],
  });
  const devices = TestBed.inject(DeviceGroups);
  devices.save({ groupId: 'g1', token: TOKEN, name: 'Montagna', isArchived: false });
  return {
    devices,
    session: TestBed.inject(GroupSession),
    keys: TestBed.inject(MemberKeys),
    sync: TestBed.inject(OfflineSync),
    store: TestBed.inject(OfflineStore),
    router: TestBed.inject(Router),
  };
}

const people = (): FakeMember[] => [
  { id: ANNA, name: 'Anna', deviceKeys: [], linkKeys: [] },
  { id: BRUNO, name: 'Bruno', deviceKeys: [], linkKeys: [] },
];

describe('nome protetto: sessione', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('proteggere il nome: la chiave va al server in un header, si salva sul dispositivo e accompagna le richieste', async () => {
    const server = fakeServer(people());
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    expect(t.session.selfProtected()).toBe(false);

    await t.keys.protect('  Telefono ');
    const post = server.state.requests.find((r) => r.method === 'POST')!;
    const key = memberKeyOf(t.devices.active())!;
    expect(isMemberKey(key)).toBe(true);
    expect(post.newKey).toBe(key);
    expect(post.url).not.toContain(key);
    expect(server.members[0].deviceKeys).toEqual([key]);

    await t.session.refresh();
    expect(t.session.self()?.isProtected).toBe(true);
    expect(t.session.selfProtected()).toBe(true);
    const last = server.state.requests.at(-1)!;
    expect(last.member).toBe(ANNA);
    expect(last.key).toBe(key);

    // Anche i dati per l'uso offline si scaricano con la chiave, e restano consultabili.
    await t.sync.run();
    expect((await t.store.group('g1'))?.members.find((m) => m.id === ANNA)?.isProtected).toBe(true);
    expect(server.state.requests.filter((r) => r.path === '/api/entries').every((r) => r.key === key)).toBe(true);
  });

  it('se il server rifiuta la registrazione la chiave non viene salvata', async () => {
    const server = fakeServer(people());
    server.members[0].deviceKeys = [KEY]; // protetto da un altro dispositivo
    const t = setup(server);
    t.devices.update('g1', { memberId: BRUNO, whoChosen: true });
    await t.session.ensureLoaded();
    t.devices.update('g1', { memberId: ANNA });
    await expect(t.keys.protect('')).rejects.toMatchObject({ status: 403 });
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('memberKeys');
  });

  it('link personale: il dispositivo registra una chiave sua, diversa da quella del link', async () => {
    const server = fakeServer(people());
    server.members[0].deviceKeys = [KEY];
    server.members[0].linkKeys = [LINK_KEY];
    const t = setup(server);

    await t.keys.redeem({ groupId: 'g1', token: TOKEN }, { memberId: ANNA, key: LINK_KEY });
    const post = server.state.requests.find((r) => r.method === 'POST')!;
    // La richiesta non dichiara un membro: porta la chiave del link e la chiave nuova, entrambe in header.
    expect(post.member).toBeNull();
    expect(post.key).toBe(LINK_KEY);
    const own = memberKeyOf(t.devices.active(), ANNA)!;
    expect(post.newKey).toBe(own);
    expect(own).not.toBe(LINK_KEY);
    expect(own).not.toBe(KEY);
    expect(server.members[0].linkKeys).toEqual([]);

    // Un secondo uso dello stesso link viene rifiutato e non tocca la chiave salvata.
    await expect(t.keys.redeem({ groupId: 'g1', token: TOKEN }, { memberId: ANNA, key: LINK_KEY })).rejects.toMatchObject({ status: 403, code: 'member_key_invalid' });
    expect(memberKeyOf(t.devices.active(), ANNA)).toBe(own);
  });

  it('creare il link personale: chiave monouso nuova, mai salvata sul dispositivo', async () => {
    const server = fakeServer(people());
    server.members[0].deviceKeys = [KEY];
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    await t.session.ensureLoaded();

    const url = await t.keys.createPersonalLink('https://conti.example.org');
    const link = parsePastedLink(url)!;
    expect(link.token).toBe(TOKEN);
    expect(link.personal?.memberId).toBe(ANNA);
    expect(server.members[0].linkKeys).toEqual([link.personal?.key]);
    expect(link.personal?.key).not.toBe(KEY);
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain(link.personal!.key);
  });

  it('chiave azzerata dall\'amministrazione: via la chiave locale, si torna a "Chi sei?" con un avviso', async () => {
    const server = fakeServer(people());
    server.members[0].deviceKeys = [KEY];
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    await t.session.ensureLoaded();
    expect(t.session.selfProtected()).toBe(true);

    server.members[0].deviceKeys = []; // reset dall'amministrazione
    await t.session.refresh();
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain(KEY);
    expect(t.session.self()).toBeNull();
    expect(t.session.loadState()).toBe('loaded');
    expect(t.session.whoRejected()).toEqual({ name: 'Anna', hadKey: true });
    // Il nome è di nuovo libero: sceglierlo toglie l'avviso.
    expect(t.session.members().find((m) => m.id === ANNA)?.isProtected).toBe(false);
    t.session.chooseMember(ANNA);
    expect(t.session.whoRejected()).toBeNull();
  });

  it('l\'avviso del nome rifiutato resta anche ricaricando l\'app, finché non si sceglie di nuovo', async () => {
    const server = fakeServer(people());
    server.members[0].deviceKeys = [KEY];
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('g1', ANNA, KEY);
    await t.session.ensureLoaded();

    server.members[0].deviceKeys = []; // reset dall'amministrazione, visto da una richiesta in background
    await t.session.refresh();
    expect(t.session.whoRejected()).toEqual({ name: 'Anna', hadKey: true });

    // App ricaricata: niente stato in memoria, si riparte da localStorage.
    const reloaded = setup(server);
    expect(readGroups(localStorage)[0]).toMatchObject({ memberId: null, rejected: { name: 'Anna', hadKey: true } });
    expect(reloaded.session.whoRejected()).toEqual({ name: 'Anna', hadKey: true });
    reloaded.session.chooseMember(null); // "Sto solo guardando" è una risposta: l'avviso sparisce
    expect(reloaded.session.whoRejected()).toBeNull();
    expect(localStorage.getItem(GROUPS_KEY)).not.toContain('rejected');
  });

  it('nome rifiutato e poi ripreso da un link personale: l\'avviso vecchio non si mostra più', () => {
    const t = setup(fakeServer(people()));
    t.devices.update('g1', { memberId: null, whoChosen: false, rejected: { name: 'Anna', hadKey: true } });
    expect(t.session.whoRejected()).toEqual({ name: 'Anna', hadKey: true });
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    expect(t.session.whoRejected()).toBeNull();
  });

  it('valori non validi per l\'avviso in localStorage si scartano', () => {
    localStorage.setItem(GROUPS_KEY, JSON.stringify([{ groupId: 'g1', token: TOKEN, name: 'M', memberId: null, rejected: { name: 3 } }]));
    expect(readGroups(localStorage)[0].rejected).toBeUndefined();
  });

  it('nome protetto da un altro dispositivo mentre lo si usava: si torna a "Chi sei?" anche da una richiesta qualsiasi', async () => {
    const server = fakeServer(people());
    const t = setup(server);
    t.devices.update('g1', { memberId: ANNA, whoChosen: true });
    await t.session.ensureLoaded();
    const navigate = vi.spyOn(t.router, 'navigateByUrl');

    server.members[0].deviceKeys = [KEY]; // Anna, quella vera, protegge il nome dal suo telefono
    await expect(unwrap(TestBed.inject(GroupApi).client.GET('/api/balances'))).rejects.toMatchObject({ status: 403 });
    TestBed.tick();
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(t.session.whoRejected()).toEqual({ name: 'Anna', hadKey: false });
    expect(navigate).toHaveBeenCalledWith('/chi-sei');
  });
});
