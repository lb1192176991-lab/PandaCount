import type { AuditEvent } from '../http/api';
import { countNews, entryNews, isAfter, isPartial, markerOf, newsActors, unseenEvents } from './unseen';

// Dati sintetici: Anna è il membro scelto su questo dispositivo, Bruno e Carla sono gli altri.
const ANNA = 'aaaaaaaa-0000-0000-0000-000000000001';
const BRUNO = 'bbbbbbbb-0000-0000-0000-000000000002';
const CARLA = 'cccccccc-0000-0000-0000-000000000003';
const NAMES: Record<string, string> = { [ANNA]: 'Anna', [BRUNO]: 'Bruno', [CARLA]: 'Carla' };

const entrySnap = (paidById: string, shareIds: string[]) => ({
  description: 'Cena',
  type: 'expense',
  totalCents: 3000,
  paidById,
  shares: shareIds.map((memberId) => ({ memberId, amountCents: 1000 })),
});

function ev(id: number, actorId: string | null, more: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id,
    createdAt: new Date(Date.UTC(2026, 11, 1, 10, id)).toISOString(),
    actor: actorId ? NAMES[actorId] : 'admin',
    actorMemberId: actorId,
    action: 'created',
    entityType: 'entry',
    entityId: `e${id}`,
    before: null,
    after: entrySnap(BRUNO, [BRUNO, CARLA]),
    actorVerified: false,
    revertsEventId: null,
    batchId: null,
    ...more,
  } as AuditEvent;
}

/** Dal più recente, come /api/audit. */
const desc = (...events: AuditEvent[]) => [...events].sort((a, b) => b.id - a.id);

describe('novità dall\'ultima visita: eventi non visti', () => {
  const groupCreated = ev(1, null, { entityType: 'group', action: 'created', entityId: null, after: { name: 'Vacanze' } });

  it('prima visita (nessun segno) e storico vuoto: nessuna novità', () => {
    expect(unseenEvents(desc(groupCreated, ev(2, BRUNO)), null, ANNA)).toEqual([]);
    expect(unseenEvents([], markerOf(groupCreated), ANNA)).toEqual([]);
    expect(countNews([])).toBe(0);
    expect(isPartial([], markerOf(groupCreated))).toBe(false);
  });

  it('contano solo gli eventi dopo il segno fatti da altri, non i propri (anche da un altro dispositivo)', () => {
    const events = desc(groupCreated, ev(2, BRUNO), ev(3, ANNA), ev(4, CARLA), ev(5, ANNA), ev(6, null));
    const unseen = unseenEvents(events, markerOf(events.find((e) => e.id === 2)!), ANNA);
    expect(unseen.map((e) => e.id)).toEqual([6, 4]);
    expect(countNews(unseen)).toBe(2);
    expect(newsActors(unseen)).toEqual(['admin', 'Carla']);
  });

  it('l\'id del membro si confronta senza badare a maiuscole e minuscole', () => {
    const events = desc(groupCreated, ev(2, ANNA.toUpperCase()));
    expect(unseenEvents(events, markerOf(groupCreated), ANNA)).toEqual([]);
  });

  it('chi sta solo guardando vede come novità gli eventi di tutti', () => {
    const events = desc(groupCreated, ev(2, ANNA), ev(3, BRUNO));
    expect(unseenEvents(events, markerOf(groupCreated), null).map((e) => e.id)).toEqual([3, 2]);
  });

  it('annullamenti: un evento altrui annullato da me non è una novità; un mio evento annullato da altri sì', () => {
    const added = ev(2, BRUNO);
    const revertedByMe = ev(3, ANNA, { action: 'reverted', entityId: 'e2', revertsEventId: 2 });
    const mine = ev(4, ANNA, { entityId: 'e4', after: entrySnap(ANNA, [ANNA, BRUNO]) });
    const revertedByCarla = ev(5, CARLA, { action: 'reverted', entityId: 'e4', revertsEventId: 4, before: entrySnap(ANNA, [ANNA, BRUNO]) });
    const unseen = unseenEvents(desc(groupCreated, added, revertedByMe, mine, revertedByCarla), markerOf(groupCreated), ANNA);
    expect(unseen.map((e) => e.id)).toEqual([5]);
    expect(entryNews(unseen, ANNA).get('e4')).toEqual({ kind: 'changed', mine: true, actors: ['Carla'] });
  });

  it('un\'importazione (e il suo annullamento) conta una volta, come nella pagina Attività', () => {
    const batch = '0192f0aa-0000-7000-8000-000000000001';
    const undo = '0192f0aa-0000-7000-8000-000000000002';
    const events = desc(
      groupCreated,
      ev(2, BRUNO, { entityType: 'member', entityId: 'm-dario', after: { name: 'Dario' }, batchId: batch }),
      ev(3, BRUNO, { action: 'imported', batchId: batch }),
      ev(4, BRUNO, { action: 'imported', batchId: batch }),
      ev(5, BRUNO, { action: 'imported', entityType: 'import', entityId: 'i1', after: { imported: 2 }, batchId: batch }),
      ev(6, CARLA, { action: 'reverted', entityId: 'e3', revertsEventId: 3, batchId: undo }),
      ev(7, CARLA, { action: 'reverted', entityType: 'import', entityId: 'i1', revertsEventId: 5, batchId: undo }),
      // Importazione di una versione precedente: senza batchId, conta solo il riepilogo.
      ev(8, CARLA, { action: 'imported' }),
      ev(9, CARLA, { action: 'imported', entityType: 'import', entityId: 'i2', after: { imported: 1 } }),
    );
    const unseen = unseenEvents(events, markerOf(groupCreated), ANNA);
    expect(unseen).toHaveLength(8);
    expect(countNews(unseen)).toBe(3);
    expect(newsActors(unseen)).toEqual(['Carla', 'Bruno']);
  });

  it('il segno non è più tra le attività salvate: si conta quello che c\'è e il numero è per difetto', () => {
    // Sul dispositivo restano solo le ultime attività (qui dalla 600 in poi); il segno è la 10.
    const events = desc(ev(600, BRUNO), ev(601, CARLA), ev(602, ANNA));
    const marker = { id: 10, at: '2026-11-01T10:00:00.000Z' };
    expect(unseenEvents(events, marker, ANNA).map((e) => e.id)).toEqual([601, 600]);
    expect(isPartial(events, marker)).toBe(true);
    // Il segno è ancora tra le attività salvate, o la più vecchia è la creazione del gruppo: il conto è esatto.
    expect(isPartial(desc(ev(10, BRUNO), ev(600, BRUNO)), marker)).toBe(false);
    expect(isPartial(desc(groupCreated, ev(600, BRUNO)), { id: 0, at: '' })).toBe(false);
  });

  it('eventi reinseriti da un backup (id più alti, date di prima) non sono novità', () => {
    const marker = { id: 50, at: '2026-12-05T10:00:00.000Z' };
    const restored = ev(900, BRUNO, { createdAt: '2026-11-20T10:00:00.000Z' });
    const sameTime = ev(901, BRUNO, { createdAt: '2026-12-05T09:59:59.900Z' });
    const later = ev(902, null, { entityType: 'group', action: 'restored', createdAt: '2026-12-06T10:00:00.000Z' });
    expect(isAfter(restored, marker)).toBe(false);
    expect(isAfter(sameTime, marker)).toBe(true);
    expect(unseenEvents(desc(restored, sameTime, later), marker, ANNA).map((e) => e.id)).toEqual([902, 901]);
    // Segno senza data (gruppo senza eventi alla prima visita): vale solo l'id.
    expect(isAfter(restored, { id: 0, at: '' })).toBe(true);
  });
});

describe('novità dall\'ultima visita: movimenti nell\'elenco', () => {
  const marker = { id: 1, at: '2026-12-01T10:00:00.000Z' };

  it('«nuovo» se aggiunto o importato dopo l\'ultima visita, anche se poi modificato; altrimenti «modificato»', () => {
    const unseen = unseenEvents(
      desc(
        ev(2, BRUNO, { entityId: 'E-NUOVO' }),
        ev(3, CARLA, { action: 'updated', entityId: 'e-nuovo', before: entrySnap(BRUNO, [BRUNO]), after: entrySnap(BRUNO, [BRUNO]) }),
        ev(4, CARLA, { action: 'deleted', entityId: 'e-vecchio', before: entrySnap(CARLA, [CARLA]), after: entrySnap(CARLA, [CARLA]) }),
        ev(5, BRUNO, { entityType: 'member', entityId: 'm1', after: { name: 'Dario' } }),
      ),
      marker,
      ANNA,
    );
    const news = entryNews(unseen, ANNA);
    expect([...news.keys()]).toEqual(['e-vecchio', 'e-nuovo']);
    expect(news.get('e-nuovo')).toEqual({ kind: 'new', mine: false, actors: ['Carla', 'Bruno'] });
    expect(news.get('e-vecchio')).toEqual({ kind: 'changed', mine: false, actors: ['Carla'] });
  });

  it('«ti riguarda» se il membro paga o ha una quota, prima o dopo la modifica (anche se è stato tolto)', () => {
    const unseen = unseenEvents(
      desc(
        ev(2, BRUNO, { entityId: 'paga', after: entrySnap(ANNA, [BRUNO]) }),
        ev(3, BRUNO, { entityId: 'quota', after: entrySnap(BRUNO, [ANNA.toUpperCase(), BRUNO]) }),
        ev(4, CARLA, { action: 'updated', entityId: 'tolta', before: entrySnap(BRUNO, [ANNA, BRUNO]), after: entrySnap(BRUNO, [BRUNO]) }),
        ev(5, CARLA, { entityId: 'altri', after: entrySnap(BRUNO, [CARLA]) }),
      ),
      marker,
      ANNA,
    );
    const news = entryNews(unseen, ANNA);
    expect(['paga', 'quota', 'tolta', 'altri'].map((id) => news.get(id)?.mine)).toEqual([true, true, true, false]);
    // Senza un membro scelto nessun movimento "ti riguarda".
    expect([...entryNews(unseen, null).values()].some((n) => n.mine)).toBe(false);
  });
});
