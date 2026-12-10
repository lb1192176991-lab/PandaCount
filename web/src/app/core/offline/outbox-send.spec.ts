import type { Entry, Me } from '../http/api';
import { MEMBER_KEY_REQUIRED } from '../http/api';
import { type CallResult, IDEMPOTENCY_KEY_REUSED, type ProblemBody, type SendDeps, callResult, sendQueue } from './outbox-send';
import type { PendingEntry } from './outbox-store';

// Invio della coda senza Angular: un finto server (risposte per id) e una finta coda in memoria.

function item(id: string, seq: number, extra: Partial<PendingEntry> = {}): PendingEntry {
  return {
    id,
    groupId: 'g',
    seq,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    memberId: 'anna',
    groupCurrency: 'EUR',
    request: { type: 'expense', description: `Spesa ${id}`, date: '2026-12-01', totalCents: 1000, paidById: 'anna', splitMode: 'equal', shares: [{ memberId: 'anna' }] },
    names: { anna: 'Anna' },
    status: 'pending',
    sent: false,
    attempts: 0,
    ...extra,
  } as PendingEntry;
}

const ok = <T>(data: T): CallResult<T> => ({ ok: true, data });
const ko = (status: number, problem: ProblemBody = {}, retryAfterSeconds: number | null = null): CallResult<never> => ({ ok: false, status, problem, retryAfterSeconds });
const me = (currency = 'EUR'): CallResult<Me> => ok({ group: { id: 'g', name: 'Gruppo', currency, isArchived: false }, member: null } as unknown as Me);
const entry = (id: string): Entry => ({ id, version: 1 }) as unknown as Entry;

function fake(items: PendingEntry[], responses: Record<string, CallResult<Entry>[]>, meResult = me()) {
  const store = new Map(items.map((i) => [i.id, i]));
  const calls: string[] = [];
  const deps: SendDeps = {
    me: () => Promise.resolve(meResult),
    post: (i) => {
      calls.push(`post ${i.id}`);
      return Promise.resolve(responses[i.id]?.shift() ?? ok(entry(i.id)));
    },
    put: (i, entryId, version) => {
      calls.push(`put ${i.id} ${entryId} ${version}`);
      return Promise.resolve(responses[`put ${i.id}`]?.shift() ?? ok(entry(entryId)));
    },
    patch: (i, fields) => {
      const cur = store.get(i.id);
      if (!cur || cur.updatedAt !== i.updatedAt) return Promise.resolve(null);
      const next = { ...cur, ...fields };
      store.set(i.id, next);
      return Promise.resolve(next);
    },
    remove: (i) => {
      if (store.get(i.id)?.updatedAt === i.updatedAt) store.delete(i.id);
      return Promise.resolve();
    },
  };
  return { store, calls, deps };
}

describe('sendQueue', () => {
  it('invia in ordine di inserimento e toglie dalla coda quelli arrivati', async () => {
    const f = fake([item('c', 3), item('a', 1), item('b', 2)], {});
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post a', 'post b', 'post c']);
    expect(out.sent.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(out.stop).toBeNull();
    expect(f.store.size).toBe(0);
  });

  it('salta quelli rifiutati in attesa di una scelta dell\'utente', async () => {
    const f = fake([item('a', 1, { status: 'failed', failure: 'invalid', error: 'x' }), item('b', 2)], {});
    await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post b']);
    expect(f.store.get('a')?.status).toBe('failed');
  });

  it('senza rete si ferma: il movimento resta in attesa, segnato come già partito', async () => {
    const f = fake([item('a', 1), item('b', 2)], { a: [ko(0)] });
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(out.stop).toBe('offline');
    expect(f.calls).toEqual(['post a']);
    expect(f.store.get('a')).toMatchObject({ status: 'pending', sent: true, attempts: 1 });
    expect(f.store.get('b')).toMatchObject({ status: 'pending', sent: false, attempts: 0 });

    // Al giro dopo riparte dallo stesso movimento, con la stessa chiave.
    const again = await sendQueue([...f.store.values()], f.deps);
    expect(again.sent.map((e) => e.id)).toEqual(['a', 'b']);
    expect(f.calls).toEqual(['post a', 'post a', 'post b']);
  });

  it.each([
    [500, 'server'],
    [503, 'server'],
    [408, 'server'],
    [401, 'unauthorized'],
  ] as const)('%i ferma la coda senza toccare i movimenti (%s)', async (status, reason) => {
    const f = fake([item('a', 1), item('b', 2)], { a: [ko(status)] });
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(out.stop).toBe(reason);
    expect(f.calls).toEqual(['post a']);
    expect(f.store.get('a')?.status).toBe('pending');
  });

  it('429 ferma la coda e riporta Retry-After', async () => {
    const f = fake([item('a', 1), item('b', 2)], { a: [ko(429, { title: 'Troppe richieste' }, 30)] });
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(out).toMatchObject({ stop: 'rateLimited', retryAfterSeconds: 30 });
    expect(f.calls).toEqual(['post a']);
  });

  it('un rifiuto dei dati (4xx) non blocca la coda: il movimento resta, con il messaggio del server', async () => {
    const f = fake([item('a', 1), item('b', 2)], { a: [ko(400, { errors: { payerId: ['Il pagatore non esiste.'] } })] });
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post a', 'post b']);
    expect(out.sent.map((e) => e.id)).toEqual(['b']);
    expect(out.failed.map((i) => i.id)).toEqual(['a']);
    expect(f.store.get('a')).toMatchObject({ status: 'failed', failure: 'invalid', error: 'Il pagatore non esiste.' });
    expect(f.store.has('b')).toBe(false);
  });

  it('nel messaggio di errore i membri citati per id diventano nomi', async () => {
    const f = fake([item('a', 1)], { a: [ko(400, { errors: { shares: ['Il membro anna non fa parte del gruppo.'] } })] });
    await sendQueue([...f.store.values()], f.deps);
    expect(f.store.get('a')?.error).toBe('Il membro Anna non fa parte del gruppo.');
  });

  it('gruppo archiviato (409) e nome protetto senza chiave (403) hanno un motivo a parte', async () => {
    const f = fake([item('a', 1), item('b', 2)], {
      a: [ko(409, { detail: 'Il gruppo è archiviato.' })],
      b: [ko(403, { code: MEMBER_KEY_REQUIRED })],
    });
    await sendQueue([...f.store.values()], f.deps);
    expect(f.store.get('a')).toMatchObject({ status: 'failed', failure: 'archived', error: 'Il gruppo è archiviato.' });
    expect(f.store.get('b')).toMatchObject({ status: 'failed', failure: 'member' });
  });

  it('valuta del gruppo cambiata: non invia e chiede conferma', async () => {
    const f = fake([item('a', 1), item('b', 2, { groupCurrency: 'GBP' })], {}, me('GBP'));
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post b']);
    expect(out.failed.map((i) => i.id)).toEqual(['a']);
    expect(f.store.get('a')?.failure).toBe('currency');
    expect(f.store.get('a')?.error).toContain('EUR');
  });

  it('/api/me non riuscito: non invia nulla', async () => {
    const f = fake([item('a', 1)], {}, ko(0));
    expect((await sendQueue([...f.store.values()], f.deps)).stop).toBe('offline');
    const g = fake([item('a', 1)], {}, ko(404));
    expect((await sendQueue([...g.store.values()], g.deps)).stop).toBe('server');
    expect([...f.calls, ...g.calls]).toEqual([]);
  });

  it('chiave già usata con altri dati e movimento non cambiato sul server: applica la correzione con un PUT', async () => {
    const f = fake([item('a', 1, { sent: true, attempts: 1 })], {
      a: [ko(422, { code: IDEMPOTENCY_KEY_REUSED, entryId: 'e-a', currentVersion: 1 })],
    });
    const out = await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post a', 'put a e-a 1']);
    expect(out.sent.map((e) => e.id)).toEqual(['e-a']);
    expect(f.store.size).toBe(0);
  });

  it('chiave già usata e movimento modificato sul server: conflitto, niente PUT', async () => {
    const f = fake([item('a', 1, { sent: true })], {
      a: [ko(422, { code: IDEMPOTENCY_KEY_REUSED, entryId: 'e-a', currentVersion: 2 })],
    });
    await sendQueue([...f.store.values()], f.deps);
    expect(f.calls).toEqual(['post a']);
    expect(f.store.get('a')).toMatchObject({ status: 'failed', failure: 'conflict' });
  });

  it('PUT in conflitto (409 entry_conflict) diventa un conflitto', async () => {
    const f = fake([item('a', 1, { sent: true })], {
      a: [ko(422, { code: IDEMPOTENCY_KEY_REUSED, entryId: 'e-a', currentVersion: 1 })],
      'put a': [ko(409, { code: 'entry_conflict' })],
    });
    await sendQueue([...f.store.values()], f.deps);
    expect(f.store.get('a')?.failure).toBe('conflict');
  });

  it('un movimento corretto o scartato durante l\'invio non viene toccato', async () => {
    const f = fake([item('a', 1), item('b', 2)], {});
    const post = f.deps.post;
    f.deps.post = async (i) => {
      const r = await post(i);
      // Corretto nel form mentre la richiesta era in volo: i dati nuovi restano in coda.
      if (i.id === 'a') f.store.set('a', { ...f.store.get('a')!, updatedAt: '2026-12-01T11:00:00.000Z', sent: false });
      return r;
    };
    f.store.delete('b'); // scartato prima che toccasse a lui
    await sendQueue([item('a', 1), item('b', 2)], f.deps);
    expect(f.calls).toEqual(['post a']);
    expect(f.store.get('a')?.updatedAt).toBe('2026-12-01T11:00:00.000Z');
  });
});

describe('callResult', () => {
  const response = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers });

  it('dati, errore del server ed errore di rete', async () => {
    expect(await callResult(Promise.resolve({ data: { id: 'x' }, response: response(201) }))).toEqual({ ok: true, data: { id: 'x' } });
    expect(await callResult(Promise.resolve({ error: { title: 'No', code: 'c' }, response: response(400) }))).toEqual({
      ok: false,
      status: 400,
      problem: { title: 'No', code: 'c' },
      retryAfterSeconds: null,
    });
    expect(await callResult(Promise.resolve({ error: 'testo', response: response(429, { 'Retry-After': '12' }) }))).toMatchObject({ status: 429, problem: {}, retryAfterSeconds: 12 });
    expect(await callResult(Promise.reject(new TypeError('Failed to fetch')))).toMatchObject({ ok: false, status: 0 });
  });
});
