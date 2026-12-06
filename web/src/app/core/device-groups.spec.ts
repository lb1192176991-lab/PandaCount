import { TestBed } from '@angular/core/testing';
import { ACTIVE_KEY, DeviceGroups, GROUPS_KEY, LEGACY_TOKEN_KEY, consumeLinkToken, parsePastedLink, readGroups, watchLinkFragments } from './device-groups';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

function fakeHistory() {
  const calls: string[] = [];
  return { calls, replaceState: (_: unknown, __: string, url?: string | URL | null) => calls.push(String(url)) };
}

describe('consumeLinkToken', () => {
  beforeEach(() => localStorage.clear());

  it('legge il token dal fragment e lo toglie dalla barra', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: `#${TOKEN}` }, h, localStorage)).toEqual({ token: TOKEN });
    expect(h.calls).toEqual(['/g']);
    expect(h.calls.join()).not.toContain(TOKEN);
  });

  it('accetta /g/ e ignora gli altri percorsi', () => {
    expect(consumeLinkToken({ pathname: '/g/', hash: `#${TOKEN}` }, fakeHistory(), localStorage)).toEqual({ token: TOKEN });
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/movimenti', hash: `#${TOKEN}` }, h, localStorage)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('un fragment non plausibile viene comunque tolto e segnalato come link rifiutato', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: '#<script>' }, h, localStorage)).toEqual({ token: null });
    expect(h.calls).toEqual(['/g']);
  });

  it('migra il token della pagina segnaposto', () => {
    localStorage.setItem(LEGACY_TOKEN_KEY, TOKEN);
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/', hash: '' }, h, localStorage)).toEqual({ token: TOKEN });
    expect(localStorage.getItem(LEGACY_TOKEN_KEY)).toBeNull();
    expect(h.calls).toEqual(['/g']);
  });
});

describe('watchLinkFragments', () => {
  beforeEach(() => localStorage.clear());

  it('consuma il fragment incollato nella scheda già aperta su /g (hashchange)', () => {
    const target = new EventTarget();
    const loc = { pathname: '/g', hash: '' };
    const h = fakeHistory();
    const links: unknown[] = [];
    const check = watchLinkFragments(target, loc, h, localStorage, (l) => links.push(l));
    check();
    expect(links).toEqual([]);
    loc.hash = `#${TOKEN}`;
    target.dispatchEvent(new Event('hashchange'));
    expect(links).toEqual([{ token: TOKEN }]);
    expect(h.calls).toEqual(['/g']);
  });

  it('dopo una navigazione verso /g con fragment il controllo consuma il token', () => {
    const loc = { pathname: '/g', hash: '#corto' };
    const h = fakeHistory();
    const links: unknown[] = [];
    watchLinkFragments(new EventTarget(), loc, h, localStorage, (l) => links.push(l))();
    expect(links).toEqual([{ token: null }]);
    expect(h.calls).toEqual(['/g']);
  });
});

describe('DeviceGroups', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('salva più gruppi, aggiorna il token dopo una rotazione e ricorda il gruppo attivo', () => {
    const devices = TestBed.inject(DeviceGroups);
    devices.save({ groupId: 'g1', token: 't1', name: 'Uno', isArchived: false });
    devices.save({ groupId: 'g2', token: 't2', name: 'Due', isArchived: false });
    expect(devices.groups().map((g) => g.groupId)).toEqual(['g2', 'g1']);
    expect(devices.active()?.groupId).toBe('g2');
    devices.update('g1', { memberId: 'm1', whoChosen: true });
    devices.save({ groupId: 'g1', token: 't1-nuovo', name: 'Uno', isArchived: false });
    const g1 = readGroups(localStorage).find((g) => g.groupId === 'g1');
    expect(g1).toMatchObject({ token: 't1-nuovo', memberId: 'm1', whoChosen: true });
    expect(localStorage.getItem(ACTIVE_KEY)).toBe('g1');
  });

  it('rimuovendo il gruppo attivo passa a un altro valido', () => {
    const devices = TestBed.inject(DeviceGroups);
    devices.save({ groupId: 'g1', token: 't1', name: 'Uno', isArchived: false });
    devices.save({ groupId: 'g2', token: 't2', name: 'Due', isArchived: false });
    devices.remove('g2');
    expect(devices.active()?.groupId).toBe('g1');
    devices.remove('g1');
    expect(devices.active()).toBeNull();
    expect(localStorage.getItem(ACTIVE_KEY)).toBeNull();
  });

  it('più schede: una scrittura parte dallo storage attuale e non perde i gruppi salvati altrove', () => {
    // Scheda A: ha il gruppo X.
    const a = TestBed.inject(DeviceGroups);
    a.save({ groupId: 'x', token: 'tx', name: 'X', isArchived: false });
    // Scheda B (stesso localStorage, memoria separata) apre il link di Y.
    TestBed.resetTestingModule();
    const b = TestBed.inject(DeviceGroups);
    b.save({ groupId: 'y', token: 'ty', name: 'Y', isArchived: false });
    // In A si risponde a "Chi sei?": il token di Y deve restare.
    a.update('x', { memberId: 'm1', whoChosen: true });
    expect(readGroups(localStorage).map((g) => [g.groupId, g.token])).toEqual([
      ['y', 'ty'],
      ['x', 'tx'],
    ]);
    expect(a.groups().map((g) => g.groupId)).toEqual(['y', 'x']);
    a.remove('x');
    expect(readGroups(localStorage).map((g) => g.groupId)).toEqual(['y']);
  });

  it("l'evento storage di un'altra scheda riallinea i gruppi", () => {
    const a = TestBed.inject(DeviceGroups);
    a.save({ groupId: 'x', token: 'tx', name: 'X', isArchived: false });
    const other = [...readGroups(localStorage), { groupId: 'y', token: 'ty', name: 'Y', isArchived: false, memberId: null, whoChosen: false }];
    localStorage.setItem(GROUPS_KEY, JSON.stringify(other));
    window.dispatchEvent(new StorageEvent('storage', { key: GROUPS_KEY, storageArea: localStorage }));
    expect(a.groups().map((g) => g.groupId)).toEqual(['x', 'y']);
  });

  it('ignora dati corrotti in localStorage', () => {
    localStorage.setItem(GROUPS_KEY, '{non json');
    expect(readGroups(localStorage)).toEqual([]);
    localStorage.setItem(GROUPS_KEY, JSON.stringify([{ groupId: 1 }, { groupId: 'g', token: 't', name: 'N', memberId: null }]));
    expect(readGroups(localStorage).map((g) => g.groupId)).toEqual(['g']);
  });
});

describe('parsePastedLink', () => {
  it("accetta l'URL intero o il solo token", () => {
    expect(parsePastedLink(` https://conti.example.org/g#${TOKEN} `)).toEqual({ token: TOKEN });
    expect(parsePastedLink(`conti.example.org/g/#${TOKEN}`)).toEqual({ token: TOKEN });
    expect(parsePastedLink(`/g#${TOKEN}`)).toEqual({ token: TOKEN });
    expect(parsePastedLink(TOKEN)).toEqual({ token: TOKEN });
  });

  it('rifiuta testi che non sono un link di gruppo', () => {
    expect(parsePastedLink('   ')).toBeNull();
    expect(parsePastedLink('ciao')).toEqual({ token: null });
    expect(parsePastedLink(`https://conti.example.org/movimenti#${TOKEN}`)).toEqual({ token: null });
    expect(parsePastedLink('https://conti.example.org/g#<script>')).toEqual({ token: null });
  });
});
