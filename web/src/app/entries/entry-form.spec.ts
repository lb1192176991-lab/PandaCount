import { TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { GroupApi, type Member } from '../core/http/api';
import { GroupSession } from '../core/group/session';
import { EntryFormPage } from './entry-form';

const member = (id: string, name: string): Member => ({ id, name, isArchived: false }) as Member;

function setup(state: 'loading' | 'loaded' | 'error', members: Member[] = []) {
  const membersSig = signal(members);
  const session = {
    loadState: signal(state),
    loadError: signal(state === 'error' ? 'Connessione non riuscita. Controlla la rete e riprova.' : ''),
    members: membersSig,
    activeMembers: computed(() => membersSig().filter((m) => !m.isArchived)),
    self: signal<Member | null>(null),
    memberId: signal<string | null>(null),
    readOnly: signal(false),
    currency: signal('EUR'),
    refresh: vi.fn(() => Promise.resolve()),
    changed: () => undefined,
  };
  const api = { client: { GET: () => Promise.resolve({ data: [], response: new Response(null, { status: 200 }) }) } };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
  });
  const fixture = TestBed.createComponent(EntryFormPage);
  fixture.detectChanges();
  return { fixture, session, el: fixture.nativeElement as HTMLElement };
}

const settle = async (fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();
    await fixture.whenStable();
  }
};

describe('EntryFormPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('gruppo senza membri: invita ad aggiungerne uno invece di restare su "Caricamento…"', async () => {
    const { fixture, el } = setup('loaded', []);
    await settle(fixture);
    expect(el.textContent).not.toContain('Caricamento');
    expect(el.textContent).toContain('Aggiungi prima un membro');
    expect(el.querySelector('a[href="/membri"]')).not.toBeNull();
  });

  it('errore nel caricare /api/me o i membri: messaggio e "Riprova"', async () => {
    const { fixture, el, session } = setup('error');
    await settle(fixture);
    expect(el.textContent).not.toContain('Caricamento');
    expect(el.textContent).toContain('Connessione non riuscita');
    const retry = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('Riprova'));
    retry?.click();
    expect(session.refresh).toHaveBeenCalled();
  });

  it('quote: scrivendo 0 il campo torna a mostrare 1, il valore usato nel calcolo', async () => {
    const { fixture, el } = setup('loaded', [member('a', 'Anna'), member('b', 'Bruno')]);
    await settle(fixture);
    const weights = Array.from(el.querySelectorAll<HTMLButtonElement>('[role=radio]')).find((b) => b.textContent?.includes('Quote'));
    weights?.click();
    await settle(fixture);
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Numero di quote di Bruno"]');
    expect(input).not.toBeNull();
    input!.value = '0';
    input!.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(input!.value).toBe('1');
  });
});
