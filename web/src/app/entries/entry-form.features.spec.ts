import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { type Entry, GroupApi, type Member, type Schemas } from '../core/http/api';
import { GroupSession } from '../core/group/session';
import { EntryFormPage } from './entry-form';

// Quote «Importi» precompilate, conflitto di modifica (409 entry_conflict) e valuta estera nel form.

type Request = Schemas['EntryRequest'];
interface Call {
  path: string;
  body: Request;
}
interface Reply {
  data?: unknown;
  error?: unknown;
  response: Response;
}

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'b0000000-0000-4000-8000-000000000002';
const C = 'c0000000-0000-4000-8000-000000000003';
const member = (id: string, name: string): Member => ({ id, name, isArchived: false }) as Member;
const TRIO = [member(A, 'Anna'), member(B, 'Bruno'), member(C, 'Carla')];

const ok = (data: unknown): Reply => ({ data, response: new Response(null, { status: 200 }) });
const conflict = (): Reply => ({
  error: { status: 409, title: 'Il movimento è stato modificato da qualcun altro nel frattempo. Ricaricalo e riprova.', code: 'entry_conflict', currentVersion: 3 },
  response: new Response(null, { status: 409 }),
});

function entry(over: Omit<Partial<Entry>, 'shares'> & { shares: Partial<Entry['shares'][number]>[] }): Entry {
  const names: Record<string, string> = { [A]: 'Anna', [B]: 'Bruno', [C]: 'Carla' };
  return {
    id: 'e1',
    date: '2026-12-01',
    type: 'expense',
    description: 'Cena',
    category: null,
    paidById: A,
    paidByName: 'Anna',
    totalCents: 0,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    deletedAt: null,
    version: 2,
    ...over,
    shares: over.shares.map((s) => ({ memberName: names[s.memberId ?? ''] ?? '', ...s })),
  } as Entry;
}

interface Options {
  members?: Member[];
  /** Movimento da modificare (rotta movimenti/:id/modifica). */
  entry?: Entry;
  currencies?: Schemas['EntryCurrencyDto'][];
}

async function setup(options: Options = {}) {
  TestBed.resetTestingModule();
  const membersSig = signal(options.members ?? TRIO);
  const session = {
    loadState: signal('loaded'),
    loadError: signal(''),
    members: membersSig,
    activeMembers: computed(() => membersSig().filter((m) => !m.isArchived)),
    self: signal<Member | null>(null),
    memberId: signal<string | null>(null),
    readOnly: signal(false),
    currency: signal('EUR'),
    refresh: vi.fn(() => Promise.resolve()),
    changed: vi.fn(),
  };
  /** Stato del movimento sul "server": le prove lo cambiano per simulare la modifica di un altro. */
  const server = { entry: options.entry ?? null };
  const puts: Call[] = [];
  const posts: Call[] = [];
  const replies: { put: Reply[] } = { put: [] };
  const gets: string[] = [];
  const api = {
    client: {
      GET: (path: string) => {
        gets.push(path);
        if (path === '/api/entries/currencies') return Promise.resolve(ok(options.currencies ?? []));
        if (path === '/api/entries/{id}') return Promise.resolve(ok(server.entry));
        return Promise.resolve(ok([]));
      },
      PUT: (path: string, init: { body: Request }) => {
        puts.push({ path, body: init.body });
        return Promise.resolve(replies.put.shift() ?? ok({ id: 'e1' }));
      },
      POST: (path: string, init: { body: Request }) => {
        posts.push({ path, body: init.body });
        return Promise.resolve(ok({ id: 'nuovo' }));
      },
    },
  };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(EntryFormPage);
  if (options.entry) fixture.componentRef.setInput('id', options.entry.id);
  const ui = new FormDriver(fixture);
  await ui.settle();
  return { fixture, ui, session, server, puts, posts, replies, gets, navigate };
}

/** Usa il form come farebbe una persona: scrive nei campi e preme i pulsanti del DOM. */
class FormDriver {
  constructor(private readonly fixture: ComponentFixture<EntryFormPage>) {}

  get el(): HTMLElement {
    return this.fixture.nativeElement as HTMLElement;
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r));
      this.fixture.detectChanges();
      await this.fixture.whenStable();
    }
  }

  private async write(input: HTMLInputElement | null, value: string): Promise<void> {
    if (!input) throw new Error('campo non trovato');
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await this.settle();
  }

  private field(label: string): HTMLInputElement | null {
    const labels = Array.from(this.el.querySelectorAll<HTMLLabelElement>('label.field'));
    return labels.find((l) => l.querySelector('.field__label')?.textContent?.trim().startsWith(label))?.querySelector('input') ?? null;
  }

  get amount(): HTMLInputElement | null {
    return this.field('Importo');
  }
  get currency(): HTMLInputElement | null {
    return this.field('Valuta');
  }
  get rate(): HTMLInputElement | null {
    return this.field('Cambio');
  }
  get description(): HTMLInputElement | null {
    return this.field('Descrizione');
  }

  setAmount = (v: string) => this.write(this.amount, v);
  setCurrency = (v: string) => this.write(this.currency, v);
  setRate = (v: string) => this.write(this.rate, v);
  setDescription = (v: string) => this.write(this.description, v);

  share(name: string): HTMLInputElement | null {
    return this.el.querySelector<HTMLInputElement>(`input[aria-label="Quota di ${name}"]`);
  }
  setShare = (name: string, v: string) => this.write(this.share(name), v);

  /** Valori dei campi delle quote, nell'ordine in cui sono mostrati. */
  shares(): Record<string, string> {
    const inputs = Array.from(this.el.querySelectorAll<HTMLInputElement>('input[aria-label^="Quota di "]'));
    return Object.fromEntries(inputs.map((i) => [(i.getAttribute('aria-label') ?? '').replace('Quota di ', ''), i.value]));
  }

  async click(text: string): Promise<void> {
    const button = Array.from(this.el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim().includes(text) || b.getAttribute('aria-label') === text,
    );
    if (!button) throw new Error(`pulsante «${text}» non trovato`);
    button.click();
    await this.settle();
  }

  has(text: string): boolean {
    return Array.from(this.el.querySelectorAll('button')).some((b) => b.textContent?.trim().includes(text));
  }

  /** Modalità di divisione selezionata. */
  mode(): string {
    return this.el.querySelector('[aria-label="Modalità di divisione"] [aria-checked="true"]')?.textContent?.trim() ?? '';
  }

  async toggle(name: string, on: boolean): Promise<void> {
    const row = Array.from(this.el.querySelectorAll<HTMLElement>('li.participant')).find((li) =>
      li.querySelector('.participant__name')?.textContent?.includes(name),
    );
    const box = row?.querySelector<HTMLInputElement>('input[type=checkbox]');
    if (!box) throw new Error(`membro «${name}» non trovato`);
    box.checked = on;
    box.dispatchEvent(new Event('change'));
    await this.settle();
  }

  async submit(): Promise<void> {
    this.el.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    await this.settle();
  }

  /** Riga di stato in fondo al form ("Tutto assegnato", "Da assegnare: ..."). */
  status(): string {
    return (this.el.querySelector('.remainder')?.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  text(): string {
    return (this.el.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
  }
}

describe('Form movimento: quote «Importi» precompilate in parti uguali', () => {
  it('passando a «Importi» i campi partono con la divisione in parti uguali (resto al primo per nome)', async () => {
    const { ui } = await setup();
    await ui.setAmount('10,00');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '3,34', Bruno: '3,33', Carla: '3,33' });
    expect(ui.status()).toContain('Tutto assegnato');
  });

  it('stesso resto di «In parti uguali»: ordine del server (nome ordinale, poi id), non quello alfabetico', async () => {
    // 'Bruno' viene prima di 'anna' nel confronto ordinale (maiuscole prima): il centesimo va a Bruno.
    const { ui } = await setup({ members: [member(A, 'anna'), member(B, 'Bruno')] });
    await ui.setAmount('10,01');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Bruno: '5,01', anna: '5,00' });

    // A parità di nome decide l'id.
    const same = await setup({ members: [member(B, 'Carla'), member(A, 'Carla')] });
    await same.ui.setAmount('0,03');
    await same.ui.click('Importi');
    const inputs = Array.from(same.ui.el.querySelectorAll<HTMLInputElement>('input[aria-label="Quota di Carla"]'));
    expect(inputs.map((i) => i.value)).toEqual(['0,02', '0,01']);
  });

  it('la somma delle quote precompilate è sempre il totale, anche con resti di più centesimi', async () => {
    const { ui } = await setup();
    await ui.click('Importi');
    for (const [total, expected] of [
      ['0,01', { Anna: '0,01', Bruno: '0,00', Carla: '0,00' }],
      ['0,02', { Anna: '0,01', Bruno: '0,01', Carla: '0,00' }],
      ['100', { Anna: '33,34', Bruno: '33,33', Carla: '33,33' }],
      ['1.234,56', { Anna: '411,52', Bruno: '411,52', Carla: '411,52' }],
      ['1000000000,00', { Anna: '333333333,34', Bruno: '333333333,33', Carla: '333333333,33' }],
    ] as const) {
      await ui.setAmount(total);
      expect(ui.shares()).toEqual(expected);
      expect(ui.status()).toContain('Tutto assegnato');
    }
  });

  it('senza totale i campi restano vuoti; scrivendo il totale si riempiono', async () => {
    const { ui } = await setup();
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '', Bruno: '', Carla: '' });
    await ui.setAmount('9');
    expect(ui.shares()).toEqual({ Anna: '3,00', Bruno: '3,00', Carla: '3,00' });
    // Totale non valido o cancellato: di nuovo vuoti, non cifre vecchie.
    await ui.setAmount('9,999');
    expect(ui.shares()).toEqual({ Anna: '', Bruno: '', Carla: '' });
    await ui.setAmount('');
    expect(ui.shares()).toEqual({ Anna: '', Bruno: '', Carla: '' });
    await ui.setAmount('0');
    expect(ui.shares()).toEqual({ Anna: '', Bruno: '', Carla: '' });
  });

  it('cambiando il totale le quote si ricalcolano, finché nessuna è stata scritta a mano', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.setAmount('20');
    expect(ui.shares()).toEqual({ Anna: '6,67', Bruno: '6,67', Carla: '6,66' });
    await ui.setAmount('20,5');
    expect(ui.shares()).toEqual({ Anna: '6,84', Bruno: '6,83', Carla: '6,83' });
  });

  it('cambiando i membri selezionati le quote si ricalcolano tra quelli rimasti', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.toggle('Anna', false);
    expect(ui.shares()).toEqual({ Bruno: '5,00', Carla: '5,00' });
    await ui.toggle('Anna', true);
    expect(ui.shares()).toEqual({ Anna: '3,34', Bruno: '3,33', Carla: '3,33' });
    await ui.click('Nessuno');
    expect(ui.shares()).toEqual({});
    await ui.click('Tutti');
    expect(ui.shares()).toEqual({ Anna: '3,34', Bruno: '3,33', Carla: '3,33' });
    await ui.toggle('Bruno', false);
    await ui.toggle('Carla', false);
    expect(ui.shares()).toEqual({ Anna: '10,00' });
  });

  it('dopo una quota scritta a mano le cifre non si toccano più: né col totale, né coi membri, né cambiando modalità', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.setShare('Anna', '5');
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33', Carla: '3,33' });
    expect(ui.status()).toContain('Assegnati 1,66 € in più');

    await ui.setAmount('30');
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33', Carla: '3,33' });

    await ui.toggle('Carla', false);
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33' });
    // Chi rientra ritrova la cifra che aveva: nessun ricalcolo.
    await ui.toggle('Carla', true);
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33', Carla: '3,33' });

    await ui.click('In parti uguali');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33', Carla: '3,33' });
    await ui.click('Quote');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '5', Bruno: '3,33', Carla: '3,33' });
  });

  it('vale come modifica a mano anche svuotare un campo', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.setShare('Bruno', '');
    await ui.setAmount('40');
    expect(ui.shares()).toEqual({ Anna: '3,34', Bruno: '', Carla: '3,33' });
  });

  it('senza modifiche a mano, uscire e rientrare in «Importi» ricalcola con il totale e i membri di adesso', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.click('In parti uguali');
    await ui.setAmount('7');
    await ui.toggle('Carla', false);
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '3,50', Bruno: '3,50' });
  });

  it('da «Quote» a «Importi» si parte comunque dalle parti uguali, non dai pesi', async () => {
    const { ui } = await setup();
    await ui.setAmount('12');
    await ui.click('Quote');
    await ui.click('Una quota in più');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '4,00', Bruno: '4,00', Carla: '4,00' });
  });

  it('«Dividi in parti uguali» compare dopo una modifica a mano e riporta alla precompilazione automatica', async () => {
    const { ui } = await setup();
    await ui.setAmount('10');
    await ui.click('Importi');
    expect(ui.has('Dividi in parti uguali')).toBe(false);
    await ui.setShare('Anna', '9');
    await ui.click('Dividi in parti uguali');
    expect(ui.shares()).toEqual({ Anna: '3,34', Bruno: '3,33', Carla: '3,33' });
    expect(ui.has('Dividi in parti uguali')).toBe(false);
    // Di nuovo automatico: segue il totale.
    await ui.setAmount('3');
    expect(ui.shares()).toEqual({ Anna: '1,00', Bruno: '1,00', Carla: '1,00' });
  });

  it('salvando le quote precompilate parte una divisione «exact» con gli stessi centesimi di «equal»', async () => {
    const { ui, posts, navigate } = await setup();
    await ui.setDescription('Pizza');
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].body.splitMode).toBe('exact');
    expect(posts[0].body.totalCents).toBe(1000);
    expect(posts[0].body.shares).toEqual([
      { memberId: A, amountCents: 334 },
      { memberId: B, amountCents: 333 },
      { memberId: C, amountCents: 333 },
    ]);
    expect(posts[0].body.expectedVersion).toBeUndefined();
    expect(navigate).toHaveBeenCalled();
  });

  it('precompilate e poi ritoccate: si salvano le cifre dell\'utente', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Pizza');
    await ui.setAmount('10');
    await ui.click('Importi');
    await ui.setShare('Anna', '4,34');
    await ui.setShare('Bruno', '2,33');
    expect(ui.status()).toContain('Tutto assegnato');
    await ui.submit();
    expect(posts[0].body.shares.map((s) => s.amountCents)).toEqual([434, 233, 333]);
  });

  it('modifica di un movimento già a importi esatti: restano i valori salvati', async () => {
    const saved = entry({
      totalCents: 1000,
      shares: [
        { memberId: A, amountCents: 700 },
        { memberId: B, amountCents: 300 },
      ],
    });
    const { ui, puts } = await setup({ entry: saved });
    expect(ui.mode()).toBe('Importi');
    expect(ui.shares()).toEqual({ Anna: '7,00', Bruno: '3,00' });

    // Né il totale, né i membri, né il giro di modalità li ricalcolano.
    await ui.setAmount('12');
    expect(ui.shares()).toEqual({ Anna: '7,00', Bruno: '3,00' });
    await ui.toggle('Carla', true);
    expect(ui.shares()).toEqual({ Anna: '7,00', Bruno: '3,00', Carla: '' });
    await ui.click('In parti uguali');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '7,00', Bruno: '3,00', Carla: '' });

    await ui.setShare('Carla', '2');
    await ui.submit();
    expect(puts[0].body.shares).toEqual([
      { memberId: A, amountCents: 700 },
      { memberId: B, amountCents: 300 },
      { memberId: C, amountCents: 200 },
    ]);
  });

  it('modifica di un movimento già a importi esatti: salvare senza toccare nulla rimanda gli stessi importi', async () => {
    const saved = entry({
      totalCents: 1000,
      shares: [
        { memberId: A, amountCents: 1 },
        { memberId: B, amountCents: 999 },
      ],
    });
    const { ui, puts } = await setup({ entry: saved });
    await ui.submit();
    expect(puts[0].body).toMatchObject({
      totalCents: 1000,
      splitMode: 'exact',
      shares: [
        { memberId: A, amountCents: 1 },
        { memberId: B, amountCents: 999 },
      ],
    });
  });

  it('modifica di un movimento in parti uguali: passando a «Importi» si precompila dal totale attuale', async () => {
    const saved = entry({
      totalCents: 1000,
      shares: [
        { memberId: A, amountCents: 334 },
        { memberId: B, amountCents: 333 },
        { memberId: C, amountCents: 333 },
      ],
    });
    const { ui } = await setup({ entry: saved });
    expect(ui.mode()).toBe('In parti uguali');
    await ui.setAmount('20');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '6,67', Bruno: '6,67', Carla: '6,66' });
  });

  it('in valuta estera le quote precompilate sono la divisione del totale originale', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Taxi');
    await ui.setAmount('100');
    await ui.setCurrency('USD');
    await ui.setRate('0,9225');
    await ui.click('Importi');
    expect(ui.shares()).toEqual({ Anna: '33,34', Bruno: '33,33', Carla: '33,33' });
    expect(ui.status()).toContain('100,00 USD');
    await ui.submit();
    expect(posts[0].body).toMatchObject({ totalCents: 10000, originalCurrency: 'USD', exchangeRate: 0.9225, splitMode: 'exact' });
    expect(posts[0].body.shares.map((s) => s.amountCents)).toEqual([3334, 3333, 3333]);
  });
});

describe('Form movimento: conflitto di modifica (409 entry_conflict)', () => {
  const saved = () =>
    entry({
      description: 'Cena',
      totalCents: 1000,
      version: 2,
      shares: [
        { memberId: A, amountCents: 500 },
        { memberId: B, amountCents: 500 },
      ],
    });

  it('in modifica manda expectedVersion con la versione letta all\'apertura; in creazione no', async () => {
    const { ui, puts } = await setup({ entry: saved() });
    await ui.submit();
    expect(puts[0].body.expectedVersion).toBe(2);

    const created = await setup();
    await created.ui.setDescription('Nuova');
    await created.ui.setAmount('5');
    await created.ui.submit();
    expect(created.posts[0].body).not.toHaveProperty('expectedVersion');
  });

  it('al 409 mostra le due scelte senza perdere quello che si è scritto', async () => {
    const { ui, replies, navigate, puts } = await setup({ entry: saved() });
    replies.put.push(conflict());
    await ui.setDescription('Cena di Natale');
    await ui.setAmount('12');
    await ui.submit();

    const alert = ui.el.querySelector('.conflict[role=alert]');
    expect(alert?.textContent).toContain('Qualcun altro ha modificato questo movimento');
    expect(ui.has('Ricarica (perdi le tue modifiche)')).toBe(true);
    expect(ui.has('Sovrascrivi comunque')).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(puts).toHaveLength(1);
    // Il form è ancora quello dell'utente.
    expect(ui.description?.value).toBe('Cena di Natale');
    expect(ui.amount?.value).toBe('12');
  });

  it('«Sovrascrivi comunque» ripete il salvataggio senza expectedVersion e va al movimento', async () => {
    const { ui, replies, navigate, puts, session } = await setup({ entry: saved() });
    replies.put.push(conflict());
    await ui.setDescription('Cena di Natale');
    await ui.submit();
    await ui.click('Sovrascrivi comunque');

    expect(puts).toHaveLength(2);
    expect(puts[0].body.expectedVersion).toBe(2);
    expect(puts[1].body).not.toHaveProperty('expectedVersion');
    expect(puts[1].body.description).toBe('Cena di Natale');
    expect(navigate).toHaveBeenCalledWith(['/movimenti', 'e1'], { replaceUrl: true });
    expect(session.changed).toHaveBeenCalled();
    expect(ui.el.querySelector('.conflict')).toBeNull();
  });

  it('«Ricarica» rimette nel form il movimento com\'è adesso e il salvataggio successivo usa la versione nuova', async () => {
    const { ui, replies, server, puts, navigate } = await setup({ entry: saved() });
    replies.put.push(conflict());
    await ui.setDescription('La mia versione');
    await ui.submit();

    // Nel frattempo qualcun altro ha cambiato descrizione, totale e divisione.
    server.entry = entry({
      description: 'Cena (corretta da Bruno)',
      totalCents: 3000,
      version: 3,
      shares: [
        { memberId: A, amountCents: 2000 },
        { memberId: B, amountCents: 1000 },
      ],
    });
    await ui.click('Ricarica (perdi le tue modifiche)');

    expect(ui.el.querySelector('.conflict')).toBeNull();
    expect(ui.description?.value).toBe('Cena (corretta da Bruno)');
    expect(ui.amount?.value).toBe('30,00');
    expect(ui.mode()).toBe('Importi');
    expect(ui.shares()).toEqual({ Anna: '20,00', Bruno: '10,00' });
    expect(navigate).not.toHaveBeenCalled();

    await ui.submit();
    expect(puts).toHaveLength(2);
    expect(puts[1].body.expectedVersion).toBe(3);
    expect(navigate).toHaveBeenCalled();
  });

  it('«Ricarica» su un movimento eliminato nel frattempo: lo dice, niente form da salvare', async () => {
    const { ui, replies, server } = await setup({ entry: saved() });
    replies.put.push(conflict());
    await ui.submit();
    server.entry = { ...saved(), version: 3, deletedAt: '2026-12-06T10:00:00Z' };
    await ui.click('Ricarica (perdi le tue modifiche)');
    expect(ui.text()).toContain('Il movimento è stato eliminato');
    expect(ui.el.querySelector('form')).toBeNull();
  });

  it('un secondo conflitto dopo «Sovrascrivi comunque» (gara vera) ripropone le scelte', async () => {
    const { ui, replies, puts } = await setup({ entry: saved() });
    replies.put.push(conflict(), conflict());
    await ui.submit();
    await ui.click('Sovrascrivi comunque');
    expect(puts).toHaveLength(2);
    expect(ui.el.querySelector('.conflict')).not.toBeNull();
  });

  it('un altro 409 (es. gruppo archiviato) resta un errore normale, senza le scelte', async () => {
    const { ui, replies } = await setup({ entry: saved() });
    replies.put.push({ error: { status: 409, title: 'Il gruppo è archiviato.' }, response: new Response(null, { status: 409 }) });
    await ui.submit();
    expect(ui.el.querySelector('.conflict')).toBeNull();
    expect(ui.text()).toContain('Il gruppo è archiviato.');
  });

  it('movimento letto senza version (dati vecchi): si salva come prima, senza expectedVersion', async () => {
    const old = saved() as Partial<Entry>;
    delete old.version;
    const { ui, puts } = await setup({ entry: old as Entry });
    await ui.submit();
    expect(puts[0].body).not.toHaveProperty('expectedVersion');
  });
});

describe('Form movimento: valuta estera', () => {
  it('di default la valuta è quella del gruppo e la richiesta non ha campi di valuta', async () => {
    const { ui, posts } = await setup();
    expect(ui.currency?.value).toBe('EUR');
    expect(ui.rate).toBeNull();
    await ui.setDescription('Spesa');
    await ui.setAmount('12,50');
    await ui.submit();
    expect(posts[0].body).not.toHaveProperty('originalCurrency');
    expect(posts[0].body).not.toHaveProperty('exchangeRate');
    expect(posts[0].body.totalCents).toBe(1250);
  });

  it('creazione in valuta estera: anteprima del convertito e richiesta con totale originale, valuta e cambio', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Hotel');
    await ui.setAmount('50');
    await ui.setCurrency('usd');
    expect(ui.currency?.value).toBe('USD');
    expect(ui.text()).toContain('Importo (USD)');
    expect(ui.text()).toContain('Cambio: 1 USD in EUR');
    await ui.setRate('0,9225');
    // 50,00 × 0,9225 = 46,125 → 46,13 (metà lontano da zero), come il server.
    expect(ui.el.querySelector('[data-testid=converted]')?.textContent?.replace(/\u00a0/g, ' ')).toBe('= 46,13 €');
    // Le quote mostrate sono nella valuta originale.
    expect(ui.status()).toContain('16,66 USD a testa');
    await ui.submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ totalCents: 5000, originalCurrency: 'USD', exchangeRate: 0.9225, splitMode: 'equal' });
  });

  it('il cambio accetta anche il punto e arriva al server come lo stesso decimale', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Sushi');
    await ui.setAmount('20000');
    await ui.setCurrency('JPY');
    await ui.setRate('0.0062');
    expect(ui.el.querySelector('[data-testid=converted]')?.textContent?.replace(/\u00a0/g, ' ')).toBe('= 124,00 €');
    await ui.submit();
    expect(JSON.stringify(posts[0].body.exchangeRate)).toBe('0.0062');
  });

  it('il cambio si precompila con l\'ultimo usato per quella valuta; una valuta mai usata lo lascia vuoto', async () => {
    const { ui } = await setup({
      currencies: [
        { currency: 'USD', exchangeRate: 0.9225 },
        { currency: 'GBP', exchangeRate: 1.17 },
      ],
    });
    const options = Array.from(ui.el.querySelectorAll<HTMLOptionElement>('datalist#currencies option')).map((o) => o.value);
    expect(options).toEqual(['EUR', 'USD', 'GBP']);
    await ui.setCurrency('USD');
    expect(ui.rate?.value).toBe('0,9225');
    expect(ui.text()).toContain('Ultimo cambio usato per USD');
    // Cambiando valuta il cambio precompilato si sostituisce.
    await ui.setCurrency('GBP');
    expect(ui.rate?.value).toBe('1,17');
    await ui.setCurrency('CHF');
    expect(ui.rate?.value).toBe('');
    // Un cambio scritto a mano non viene sostituito.
    await ui.setRate('1,05');
    await ui.setCurrency('USD');
    expect(ui.rate?.value).toBe('1,05');
  });

  it('valuta o cambio non validi: messaggio e nessuna richiesta', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Taxi');
    await ui.setAmount('10');
    await ui.setCurrency('US');
    await ui.submit();
    expect(ui.text()).toContain('La valuta è un codice di tre lettere');
    await ui.setCurrency('USD');
    await ui.submit();
    expect(ui.text()).toContain('Scrivi il cambio');
    await ui.setRate('0');
    await ui.submit();
    expect(ui.text()).toContain('Il cambio deve essere maggiore di zero');
    await ui.setRate('0,123456789');
    await ui.submit();
    expect(ui.text()).toContain('al massimo 8 decimali');
    expect(posts).toHaveLength(0);
  });

  it('convertito oltre l\'importo massimo: errore nel form', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Casa');
    await ui.setAmount('1000000000');
    await ui.setCurrency('USD');
    await ui.setRate('2');
    await ui.submit();
    expect(ui.text()).toContain('Importo convertito troppo grande');
    expect(posts).toHaveLength(0);
  });

  it('tornando alla valuta del gruppo (anche in minuscolo o vuota) il movimento è normale', async () => {
    const { ui, posts } = await setup();
    await ui.setDescription('Spesa');
    await ui.setAmount('10');
    await ui.setCurrency('USD');
    await ui.setRate('0,9');
    await ui.setCurrency('eur');
    expect(ui.rate).toBeNull();
    expect(ui.el.querySelector('[data-testid=converted]')).toBeNull();
    await ui.submit();
    await ui.setCurrency('');
    await ui.submit();
    for (const p of posts) expect(p.body).not.toHaveProperty('originalCurrency');
    expect(posts).toHaveLength(2);
  });

  it('rimborso in valuta estera: la quota del destinatario è il totale originale', async () => {
    const { ui, posts } = await setup();
    await ui.click('Rimborso');
    await ui.setAmount('30');
    await ui.setCurrency('USD');
    await ui.setRate('0,5');
    const to = Array.from(ui.el.querySelectorAll<HTMLSelectElement>('select')).at(-1)!;
    to.value = B;
    to.dispatchEvent(new Event('change'));
    await ui.settle();
    await ui.submit();
    expect(posts[0].body).toMatchObject({
      type: 'transfer',
      totalCents: 3000,
      originalCurrency: 'USD',
      exchangeRate: 0.5,
      shares: [{ memberId: B, amountCents: 3000 }],
    });
  });

  describe('modifica senza perdite', () => {
    // 100,00 USD a 0,9225 = 92,25 €; quote originali 33,33 / 33,33 / 33,34 → 30,75 € a testa.
    const foreignExact = () =>
      entry({
        description: 'Hotel',
        totalCents: 9225,
        originalCurrency: 'USD',
        originalTotalCents: 10000,
        exchangeRate: 0.9225,
        version: 4,
        shares: [
          { memberId: A, amountCents: 3075, originalAmountCents: 3333 },
          { memberId: B, amountCents: 3075, originalAmountCents: 3333 },
          { memberId: C, amountCents: 3075, originalAmountCents: 3334 },
        ],
      });

    it('riapre con totale e quote originali, valuta e cambio salvati', async () => {
      const { ui } = await setup({ entry: foreignExact() });
      expect(ui.amount?.value).toBe('100,00');
      expect(ui.currency?.value).toBe('USD');
      expect(ui.rate?.value).toBe('0,9225');
      expect(ui.mode()).toBe('Importi');
      expect(ui.shares()).toEqual({ Anna: '33,33', Bruno: '33,33', Carla: '33,34' });
      expect(ui.el.querySelector('[data-testid=converted]')?.textContent?.replace(/\u00a0/g, ' ')).toBe('= 92,25 €');
      expect(ui.status()).toContain('Tutto assegnato');
    });

    it('salvare senza cambiare nulla rimanda esattamente i dati originali', async () => {
      const { ui, puts } = await setup({ entry: foreignExact() });
      await ui.submit();
      expect(puts[0].body).toEqual({
        date: '2026-12-01',
        type: 'expense',
        description: 'Hotel',
        paidById: A,
        totalCents: 10000,
        category: null,
        originalCurrency: 'USD',
        exchangeRate: 0.9225,
        expectedVersion: 4,
        splitMode: 'exact',
        shares: [
          { memberId: A, amountCents: 3333 },
          { memberId: B, amountCents: 3333 },
          { memberId: C, amountCents: 3334 },
        ],
      });
    });

    it('cambiare solo la descrizione non tocca valuta, cambio e quote', async () => {
      const { ui, puts } = await setup({ entry: foreignExact(), currencies: [{ currency: 'USD', exchangeRate: 0.95 }] });
      await ui.setDescription('Hotel Roma');
      await ui.submit();
      // Il cambio resta quello salvato con il movimento, non l'ultimo usato nel gruppo.
      expect(puts[0].body).toMatchObject({ description: 'Hotel Roma', totalCents: 10000, originalCurrency: 'USD', exchangeRate: 0.9225 });
      expect(puts[0].body.shares.map((s) => s.amountCents)).toEqual([3333, 3333, 3334]);
    });

    it('quote originali in parti uguali: riapre in «In parti uguali» e rimanda il totale originale', async () => {
      // 10,00 USD a 0,5: quote originali 3,34 / 3,33 / 3,33.
      const saved = entry({
        totalCents: 500,
        originalCurrency: 'USD',
        originalTotalCents: 1000,
        exchangeRate: 0.5,
        shares: [
          { memberId: A, amountCents: 167, originalAmountCents: 334 },
          { memberId: B, amountCents: 167, originalAmountCents: 333 },
          { memberId: C, amountCents: 166, originalAmountCents: 333 },
        ],
      });
      const { ui, puts } = await setup({ entry: saved });
      expect(ui.mode()).toBe('In parti uguali');
      await ui.submit();
      expect(puts[0].body).toMatchObject({ totalCents: 1000, originalCurrency: 'USD', exchangeRate: 0.5, splitMode: 'equal' });
    });

    it('cambio con otto decimali e cambio piccolissimo: riletti e rimandati identici', async () => {
      for (const [value, text] of [
        [1.23456789, '1,23456789'],
        [0.00000001, '0,00000001'],
      ] as const) {
        const saved = entry({
          totalCents: 1,
          originalCurrency: 'XYZ',
          originalTotalCents: 100,
          exchangeRate: value,
          shares: [{ memberId: A, amountCents: 1, originalAmountCents: 100 }],
        });
        const { ui, puts } = await setup({ entry: saved });
        expect(ui.rate?.value).toBe(text);
        await ui.submit();
        expect(puts[0].body.exchangeRate).toBe(value);
      }
    });

    it('rimborso in valuta estera: riapre e rimanda l\'importo originale', async () => {
      const saved = entry({
        type: 'transfer',
        description: 'Rimborso',
        totalCents: 1500,
        originalCurrency: 'USD',
        originalTotalCents: 3000,
        exchangeRate: 0.5,
        shares: [{ memberId: B, amountCents: 1500, originalAmountCents: 3000 }],
      });
      const { ui, puts } = await setup({ entry: saved });
      expect(ui.amount?.value).toBe('30,00');
      await ui.submit();
      expect(puts[0].body).toMatchObject({
        totalCents: 3000,
        originalCurrency: 'USD',
        exchangeRate: 0.5,
        shares: [{ memberId: B, amountCents: 3000 }],
      });
    });

    it('movimento nella valuta del gruppo: modificarlo non aggiunge campi di valuta', async () => {
      const saved = entry({
        totalCents: 1000,
        originalCurrency: null,
        originalTotalCents: null,
        exchangeRate: null,
        shares: [
          { memberId: A, amountCents: 500, originalAmountCents: null },
          { memberId: B, amountCents: 500, originalAmountCents: null },
        ],
      });
      const { ui, puts } = await setup({ entry: saved });
      expect(ui.currency?.value).toBe('EUR');
      await ui.submit();
      expect(puts[0].body).not.toHaveProperty('originalCurrency');
      expect(puts[0].body).not.toHaveProperty('exchangeRate');
      expect(puts[0].body.totalCents).toBe(1000);
    });

    it('togliere la valuta estera in modifica: il movimento torna nella valuta del gruppo con le cifre scritte', async () => {
      const { ui, puts } = await setup({ entry: foreignExact() });
      await ui.setCurrency('EUR');
      await ui.submit();
      expect(puts[0].body).not.toHaveProperty('originalCurrency');
      expect(puts[0].body.totalCents).toBe(10000);
    });
  });
});
