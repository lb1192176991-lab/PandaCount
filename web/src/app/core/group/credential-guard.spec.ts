import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { ApiStatus } from '../http/api';
import { CredentialGuard } from './credential-guard';
import { DeviceGroups } from './device-groups';
import { OFFLINE_IDB } from '../offline/offline-store';

const TOKEN_A = 'token-del-gruppo-a-0123456789';
const TOKEN_B = 'token-del-gruppo-b-0123456789';
const ANNA = '019b0000-0000-7000-8000-00000000000a';
const KEY = 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk_-';
const OTHER_KEY = 'ooooooooooooooooooooooooooooooooooooooooo_-';

function setup() {
  localStorage.clear();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [provideRouter([{ path: '**', children: [] }]), { provide: OFFLINE_IDB, useValue: new IDBFactory() }] });
  const devices = TestBed.inject(DeviceGroups);
  devices.save({ groupId: 'gb', token: TOKEN_B, name: 'Mare', isArchived: false });
  devices.save({ groupId: 'ga', token: TOKEN_A, name: 'Montagna', isArchived: false });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl');
  return { devices, navigate, guard: TestBed.inject(CredentialGuard), status: TestBed.inject(ApiStatus) };
}

describe('CredentialGuard', () => {
  it('due 401 ravvicinati: entrambi i gruppi diventano "link non valido"', () => {
    const t = setup();
    t.status.tokenRejected.next(TOKEN_A);
    t.status.tokenRejected.next(TOKEN_B);
    expect(t.devices.groups().map((g) => [g.groupId, g.invalid])).toEqual([
      ['ga', true],
      ['gb', true],
    ]);
    // Solo il gruppo attivo porta alla pagina del link non valido.
    expect(t.navigate).toHaveBeenCalledTimes(1);
    expect(t.navigate).toHaveBeenCalledWith('/link-non-valido');
  });

  it('nome protetto rifiutato: elimina la chiave solo se la richiesta rispecchia il dispositivo', () => {
    const t = setup();
    t.devices.update('ga', { memberId: ANNA, whoChosen: true });
    t.devices.setMemberKey('ga', ANNA, KEY);
    // Richiesta partita con un'altra chiave: vecchia, non si scarta nulla.
    expect(t.guard.dropRejectedMember({ token: TOKEN_A, memberId: ANNA, hadKey: true, key: OTHER_KEY })).toBe('stale');
    expect(t.devices.active()).toMatchObject({ memberId: ANNA, memberKeys: { [ANNA]: KEY } });
    expect(t.guard.dropRejectedMember({ token: TOKEN_A, memberId: ANNA, hadKey: true, key: KEY })).toBe('dropped');
    expect(t.devices.active()).toMatchObject({ memberId: null, whoChosen: false });
    expect(t.devices.active()?.memberKeys).toBeUndefined();
    // Gruppo non attivo o membro diverso: nulla da fare sul gruppo attivo.
    expect(t.guard.dropRejectedMember({ token: TOKEN_B, memberId: ANNA, hadKey: false, key: null })).toBeNull();
  });
});
