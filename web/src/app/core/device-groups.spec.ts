import { TestBed } from '@angular/core/testing';
import { ACTIVE_KEY, DeviceGroups, GROUPS_KEY, LEGACY_TOKEN_KEY, consumeLinkToken, readGroups } from './device-groups';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';

function fakeHistory() {
  const calls: string[] = [];
  return { calls, replaceState: (_: unknown, __: string, url?: string | URL | null) => calls.push(String(url)) };
}

describe('consumeLinkToken', () => {
  beforeEach(() => localStorage.clear());

  it('legge il token dal fragment e lo toglie dalla barra', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: `#${TOKEN}` }, h, localStorage)).toBe(TOKEN);
    expect(h.calls).toEqual(['/g']);
    expect(h.calls.join()).not.toContain(TOKEN);
  });

  it('accetta /g/ e ignora gli altri percorsi', () => {
    expect(consumeLinkToken({ pathname: '/g/', hash: `#${TOKEN}` }, fakeHistory(), localStorage)).toBe(TOKEN);
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/movimenti', hash: `#${TOKEN}` }, h, localStorage)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('un fragment non plausibile viene comunque tolto ma non usato', () => {
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/g', hash: '#<script>' }, h, localStorage)).toBeNull();
    expect(h.calls).toEqual(['/g']);
  });

  it('migra il token della pagina segnaposto', () => {
    localStorage.setItem(LEGACY_TOKEN_KEY, TOKEN);
    const h = fakeHistory();
    expect(consumeLinkToken({ pathname: '/', hash: '' }, h, localStorage)).toBe(TOKEN);
    expect(localStorage.getItem(LEGACY_TOKEN_KEY)).toBeNull();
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

  it('ignora dati corrotti in localStorage', () => {
    localStorage.setItem(GROUPS_KEY, '{non json');
    expect(readGroups(localStorage)).toEqual([]);
    localStorage.setItem(GROUPS_KEY, JSON.stringify([{ groupId: 1 }, { groupId: 'g', token: 't', name: 'N', memberId: null }]));
    expect(readGroups(localStorage).map((g) => g.groupId)).toEqual(['g']);
  });
});
