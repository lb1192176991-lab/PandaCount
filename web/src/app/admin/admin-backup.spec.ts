import { TestBed } from '@angular/core/testing';
import createClient from 'openapi-fetch';
import type { paths } from '../api/schema';
import { type AdminGroup, adminAuthMiddleware } from '../core/http/api';
import { AdminBackup, MAX_BACKUP_BYTES } from './admin-backup';

const GROUP = { id: '11111111-1111-4111-8111-111111111111', name: 'Vacanze', isArchived: false } as AdminGroup;
const TOKEN = 'token-admin-di-prova';

const json = (status: number, body: unknown, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': type } });

const restoredBody = (newIds: boolean) => ({
  group: { ...GROUP, name: newIds ? 'Vacanze (copia)' : 'Vacanze' },
  link: { accessToken: 'tok', linkPath: '/g#tok' },
  newIds,
  members: 2,
  entries: 1,
  auditEvents: 4,
  memberKeys: newIds ? 0 : 1,
});

function setup(respond: (req: Request) => Response) {
  const requests: Request[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const req = input as Request;
    requests.push(req);
    return Promise.resolve(respond(req));
  });
  // Il client arriva dalla pagina /admin: lo stesso middleware, con il token in memoria.
  const client = createClient<paths>({ baseUrl: 'http://localhost' });
  client.use(adminAuthMiddleware(() => TOKEN, { rateLimited: () => undefined }));
  const fixture = TestBed.createComponent(AdminBackup);
  fixture.componentRef.setInput('client', client);
  fixture.componentRef.setInput('groups', [GROUP]);
  let restored = 0;
  fixture.componentInstance.restored.subscribe(() => restored++);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;

  const pick = (file: File) => {
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  const submit = async () => {
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
    fixture.detectChanges();
  };
  return { fixture, el, requests, pick, submit, restoredCount: () => restored, fetchSpy };
}

const backupFile = (size = 20) => new File(['x'.repeat(size)], 'backup.json', { type: 'application/json' });

describe('AdminBackup', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('ripristina il file come corpo JSON con il token admin e mostra il link nuovo una volta', async () => {
    const { el, requests, pick, submit, restoredCount } = setup(() => json(201, restoredBody(false)));
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    pick(backupFile());
    await submit();

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('http://localhost/api/admin/groups/restore?newIds=false');
    expect(req.headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(req.headers.get('Content-Type')).toBe('application/json');
    // Il token admin non finisce mai nell'URL.
    expect(req.url).not.toContain(TOKEN);

    expect(el.querySelector<HTMLInputElement>('[data-testid="restored-link"]')!.value).toBe(`${location.origin}/g#tok`);
    expect(el.textContent).toContain('Ripristinato «Vacanze»');
    expect(el.textContent).toContain('2 membri, 1 movimento, 4 eventi dello storico');
    expect(restoredCount()).toBe(1);
  });

  it('se il gruppo esiste già suggerisce la copia, e con la spunta manda newIds=true', async () => {
    const { el, requests, pick, submit, restoredCount, fixture } = setup((req) =>
      req.url.endsWith('newIds=true')
        ? json(201, restoredBody(true))
        : json(409, { title: 'Esiste già.', status: 409, code: 'backup_group_exists' }, 'application/problem+json'),
    );
    pick(backupFile());
    await submit();
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('esiste già in questa istanza');
    expect(el.querySelector('[data-testid="restored-link"]')).toBeNull();
    expect(restoredCount()).toBe(0);

    const copy = el.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    copy.checked = true;
    copy.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await submit();
    expect(requests[1].url).toContain('newIds=true');
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.textContent).toContain('Ripristinato «Vacanze (copia)»');
    expect(el.textContent).toContain('i nomi protetti sono tornati liberi');
  });

  it('elenca gli errori di validazione del server e non mostra nessun link', async () => {
    const { el, pick, submit } = setup(() =>
      json(
        400,
        { title: 'Dati non validi.', status: 400, errors: { 'entries[0]': ['Movimento 1: la somma delle quote non torna.'], group: ['Il gruppo: manca «name».'] } },
        'application/problem+json',
      ),
    );
    pick(backupFile());
    await submit();
    const alert = el.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('non è un backup valido');
    expect(Array.from(alert.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'Movimento 1: la somma delle quote non torna.',
      'Il gruppo: manca «name».',
    ]);
    expect(el.querySelector('[data-testid="restored-link"]')).toBeNull();
  });

  it('un file oltre il limite non parte nemmeno', async () => {
    const { el, requests, pick, submit } = setup(() => json(500, {}));
    const big = backupFile(1);
    Object.defineProperty(big, 'size', { value: MAX_BACKUP_BYTES + 1 });
    pick(big);
    await submit();
    expect(requests).toHaveLength(0);
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('al massimo 25 MB');
  });

  it('scarica il backup del gruppo scelto con Authorization, senza token nell’URL', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:prova');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    const { el, requests } = setup(
      () =>
        new Response('{"format":"pandacount-backup"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="pandacount-backup-11111111-20261206-1200.json"' },
        }),
    );
    const button = Array.from(el.querySelectorAll('button')).find((b) => b.textContent.includes('Scarica backup'))!;
    button.click();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`http://localhost/api/admin/groups/${GROUP.id}/backup`);
    expect(requests[0].headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(saved).toEqual(['pandacount-backup-11111111-20261206-1200.json']);
  });
});
