import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError, GroupApi, type Member } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { type GroupSnapshot, OFFLINE_IDB, OfflineStore } from '../core/offline/offline-store';
import { BalancesPage } from './balances';

const IBAN = 'IT60X0542811101000000123456';

const members = [
  { id: 'a', name: 'Anna', isArchived: false, createdAt: '2026-12-01T10:00:00Z', isProtected: false, payment: null },
  { id: 'b', name: 'Bruno', isArchived: false, createdAt: '2026-12-01T10:00:00Z', isProtected: false, payment: { iban: IBAN, paypalMe: 'bruno82', note: 'Satispay: 333 1234567' } },
  { id: 'c', name: 'Carla', isArchived: false, createdAt: '2026-12-01T10:00:00Z', isProtected: false },
] as Member[];

const balances = [
  { memberId: 'a', memberName: 'Anna', isArchived: false, paidCents: 0, owedCents: 1730, balanceCents: -1730 },
  { memberId: 'b', memberName: 'Bruno', isArchived: false, paidCents: 1230, owedCents: 0, balanceCents: 1230 },
  { memberId: 'c', memberName: 'Carla', isArchived: false, paidCents: 500, owedCents: 0, balanceCents: 500 },
];

const settlements = [
  { fromMemberId: 'a', fromName: 'Anna', toMemberId: 'b', toName: 'Bruno', amountCents: 1230 },
  { fromMemberId: 'a', fromName: 'Anna', toMemberId: 'c', toName: 'Carla', amountCents: 500 },
];

const snapshot = (): GroupSnapshot =>
  ({
    groupId: 'g1',
    syncedAt: '2026-12-06T12:00:00.000Z',
    me: { group: { id: 'g1', name: 'Vacanze', currency: 'EUR', isArchived: false }, member: null },
    members,
    balances,
    settlements,
    audit: [],
    entries: [],
  }) as unknown as GroupSnapshot;

async function setup(online: boolean) {
  TestBed.resetTestingModule();
  const offline = signal(!online);
  const savedMembers = signal<Member[]>([]);
  const api = {
    client: {
      GET: (path: string) =>
        online
          ? Promise.resolve({ data: path === '/api/balances' ? { currency: 'EUR', balances } : settlements, response: new Response(null, { status: 200 }) })
          : Promise.reject(new ApiError(0, 'Rete assente')),
    },
  };
  const session = {
    group: signal({ groupId: 'g1' }),
    version: signal(0),
    memberId: signal<string | null>('a'),
    members: savedMembers,
    currency: computed(() => 'EUR'),
    readOnly: computed(() => false),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: OFFLINE_IDB, useValue: new IDBFactory() },
      { provide: GroupApi, useValue: api },
      { provide: GroupSession, useValue: session },
      { provide: Connectivity, useValue: { offline } },
    ],
  });
  // Dati dell'ultima sincronizzazione nel vero OfflineStore (IndexedDB finto): i membri con i dati di pagamento.
  const store = TestBed.inject(OfflineStore);
  expect(await store.save(snapshot())).toBe(true);
  savedMembers.set((await store.group('g1'))!.members);

  const fixture = TestBed.createComponent(BalancesPage);
  fixture.detectChanges();
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await fixture.whenStable();
    fixture.detectChanges();
  }
  return fixture.nativeElement as HTMLElement;
}

describe('BalancesPage: come pagare nei rimborsi suggeriti', () => {
  it('sotto il rimborso verso chi ha i dati di pagamento: IBAN, PayPal con importo e nota', async () => {
    const el = await setup(true);
    const items = el.querySelectorAll('.settlement');
    expect(items.length).toBe(2);
    const toBruno = items[0];
    expect(toBruno.querySelector('[data-testid="payment-iban"]')?.textContent).toBe('IT60 X054 2811 1010 0000 0123 456');
    expect(toBruno.querySelector('[data-testid="payment-paypal"]')?.getAttribute('href')).toBe('https://paypal.me/bruno82/12.30EUR');
    expect(toBruno.querySelector('[data-testid="payment-note"]')?.textContent).toBe('Satispay: 333 1234567');
    // Carla non ha dati di pagamento: niente riquadro.
    expect(items[1].querySelector('app-payment-options')).toBeNull();
  });

  it('offline, dai dati salvati sul dispositivo: «Copia IBAN» e il link restano, «Segna come pagato» no', async () => {
    const el = await setup(false);
    const toBruno = el.querySelectorAll('.settlement')[0];
    expect(toBruno.querySelector('[data-testid="payment-iban"]')?.textContent).toBe('IT60 X054 2811 1010 0000 0123 456');
    const buttons = [...toBruno.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.find((b) => b.textContent?.includes('Segna come pagato'))?.disabled).toBe(true);
    expect(buttons.find((b) => b.textContent?.includes('Copia IBAN'))?.disabled).toBe(false);
    expect(toBruno.querySelector('[data-testid="payment-paypal"]')).not.toBeNull();
  });
});
