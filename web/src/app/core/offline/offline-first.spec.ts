import { ApiError } from '../http/api';
import { OfflineFirst, type OfflineFirstLoad } from './offline-first';

// Lo schema "prima la rete, poi i dati salvati" delle pagine offline, senza Angular attorno.

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const offline = () => new ApiError(0, 'Connessione non riuscita.');

/** Una pagina finta: registra cosa le viene chiesto di mostrare. */
function page() {
  const shown: string[] = [];
  const req = (key: string, remote: Promise<string>, saved: Promise<string | null>, extra: Partial<OfflineFirstLoad<string, string, string>> = {}) => ({
    key,
    remote: () => remote,
    saved: () => saved,
    showRemote: (d: string) => shown.push(`rete:${d}`),
    showSaved: (d: string, fallback: boolean) => shown.push(`${fallback ? 'riserva' : 'anteprima'}:${d}`),
    clear: () => shown.push('vuoto'),
    ...extra,
  });
  return { shown, req };
}

describe('OfflineFirst', () => {
  it("vale solo l'ultima richiesta: una risposta vecchia non sovrascrive quella nuova", async () => {
    const loader = new OfflineFirst();
    const { shown, req } = page();
    const first = deferred<string>();
    const second = deferred<string>();
    const a = loader.load(req('g1', first.promise, Promise.resolve(null)));
    const b = loader.load(req('g2', second.promise, Promise.resolve(null)));
    expect(loader.loading()).toBe(true);
    second.resolve('nuova');
    await b;
    first.resolve('vecchia');
    await a;
    expect(shown).toEqual(['rete:nuova']);
    expect(loader.loading()).toBe(false);
  });

  it("anteprima dei dati salvati, poi la rete; l'anteprima arrivata tardi non sostituisce la rete", async () => {
    const loader = new OfflineFirst();
    const { shown, req } = page();
    const remote = deferred<string>();
    const p = loader.load(req('g1', remote.promise, Promise.resolve('salvati'), { preview: true }));
    await flush();
    remote.resolve('server');
    await p;
    expect(shown).toEqual(['anteprima:salvati', 'rete:server']);
    expect(loader.fromDevice()).toBe(false);

    // Stesso gruppo: niente anteprima. Gruppo nuovo con la rete più veloce del dispositivo: l'anteprima si scarta.
    const saved = deferred<string | null>();
    await loader.load(req('g1', Promise.resolve('server2'), Promise.resolve('salvati'), { preview: true }));
    const q = loader.load(req('g2', Promise.resolve('server3'), saved.promise, { preview: true }));
    await q;
    saved.resolve('salvati-g2');
    await flush();
    expect(shown).toEqual(['anteprima:salvati', 'rete:server', 'rete:server2', 'rete:server3']);
  });

  it('senza rete restano i dati salvati (fromDevice); senza dati salvati, errore', async () => {
    const loader = new OfflineFirst();
    const { shown, req } = page();
    await loader.load(req('g1', Promise.reject(offline()), Promise.resolve('salvati')));
    expect(shown).toEqual(['riserva:salvati']);
    expect(loader.fromDevice()).toBe(true);
    expect(loader.error()).toBe('');

    await loader.load(req('g2', Promise.reject(offline()), Promise.resolve(null), { offlineMessage: 'Serve la rete.' }));
    expect(shown).toEqual(['riserva:salvati', 'vuoto']);
    expect(loader.error()).toBe('Serve la rete.');
  });

  it("su un errore restano i dati dello stesso gruppo, salvo keepOnError: false", async () => {
    const loader = new OfflineFirst();
    const { shown, req } = page();
    const notFound = () => Promise.reject(new ApiError(404, 'Elemento non trovato.'));
    await loader.load(req('g1', Promise.resolve('server'), Promise.resolve(null)));
    await loader.load(req('g1', notFound(), Promise.resolve('salvati')));
    expect(shown).toEqual(['rete:server']);
    expect(loader.error()).toBe('Elemento non trovato.');
    expect(loader.isShowing('g1')).toBe(true);

    await loader.load(req('g1', notFound(), Promise.resolve(null), { keepOnError: false }));
    expect(shown).toEqual(['rete:server', 'vuoto']);
    expect(loader.isShowing('g1')).toBe(false);
  });
});
