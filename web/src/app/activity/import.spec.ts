import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { GroupApi, type ImportResult } from '../core/http/api';
import { GroupSession } from '../core/group/session';
import { ImportPage } from './import';

function result(n: number, imported = false): ImportResult {
  return { totalRows: n, entriesToImport: n, duplicates: 0, skippedDeleted: 0, newMembers: [], errors: [], imported } as unknown as ImportResult;
}

interface Call {
  dryRun: boolean;
  files: string[];
  resolve: (r: { data?: unknown; error?: unknown; response: Response }) => void;
  reject: (e: unknown) => void;
}

function setup() {
  const calls: Call[] = [];
  const api = {
    client: {
      POST: (_path: string, opts: { params: { query: { dryRun: boolean } }; bodySerializer: () => FormData }) =>
        new Promise((resolve, reject) => {
          const form = opts.bodySerializer();
          const files = form.getAll('file').map((f) => (f as File).name);
          calls.push({ dryRun: opts.params.query.dryRun, files, resolve, reject });
        }),
    },
  };
  const session = { readOnly: signal(false), changed: () => undefined, reloadMembers: () => Promise.resolve() };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: GroupApi, useValue: api }, { provide: GroupSession, useValue: session }],
  });
  const fixture = TestBed.createComponent(ImportPage);
  fixture.detectChanges();
  return { fixture, page: fixture.componentInstance, calls, el: fixture.nativeElement as HTMLElement };
}

const file = (name: string) => new File(['[]'], name, { type: 'application/json' });
const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
const tick = () => new Promise((r) => setTimeout(r));

describe('ImportPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it("scarta l'anteprima di una selezione superata e conferma esattamente i file dell'anteprima mostrata", async () => {
    const { fixture, page, calls, el } = setup();
    page.select([file('uno.json')]);
    page.select([file('a.json'), file('b.json')]);
    // La risposta nuova arriva prima di quella vecchia.
    calls[1].resolve(ok(result(3)));
    await tick();
    calls[0].resolve(ok(result(1)));
    await tick();
    fixture.detectChanges();
    expect(el.textContent).toContain('Importa 3 movimenti');
    const done = page.confirm();
    expect(calls[2]).toMatchObject({ dryRun: false, files: ['a.json', 'b.json'] });
    calls[2].resolve(ok(result(3, true)));
    await done;
  });

  it('il pulsante non mostra il conteggio di file diversi da quelli selezionati', async () => {
    const { fixture, page, calls, el } = setup();
    page.select([file('uno.json')]);
    calls[0].resolve(ok(result(1)));
    await tick();
    page.select([file('tre.json')]);
    fixture.detectChanges();
    expect(el.textContent).not.toContain('Importa 1 movimenti');
    const confirming = page.confirm();
    expect(calls.filter((c) => !c.dryRun)).toEqual([]);
    await confirming;
    calls[1].resolve(ok(result(3)));
    await tick();
    const done = page.confirm();
    expect(calls[2]).toMatchObject({ dryRun: false, files: ['tre.json'] });
    calls[2].resolve(ok(result(3, true)));
    await done;
  });

  it('gli errori passano da errorMessage (rete, 413, 5xx)', async () => {
    const { fixture, page, calls, el } = setup();
    page.select([file('uno.json')]);
    calls[0].reject(new TypeError('Failed to fetch'));
    await tick();
    fixture.detectChanges();
    expect(el.textContent).toContain('Connessione non riuscita');
    expect(el.textContent).not.toContain('Failed to fetch');
    page.select([file('grande.json')]);
    calls[1].resolve({ error: undefined, response: new Response(null, { status: 413 }) });
    await tick();
    fixture.detectChanges();
    expect(el.textContent).toContain('File troppo grande');
    page.select([file('x.json')]);
    calls[2].resolve({ error: undefined, response: new Response(null, { status: 503 }) });
    await tick();
    fixture.detectChanges();
    expect(el.textContent).toContain('Il server non risponde correttamente');
  });
});
