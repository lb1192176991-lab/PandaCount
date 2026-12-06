import type { AuditEvent } from './api';
import { type AuditFilters, type RevertResult, auditQuery, dayBoundary, describeHistoryEvent, filterAudit, isRevertable, revertPrompt, revertSummary } from './revert';

function ev(partial: Partial<AuditEvent>): AuditEvent {
  return {
    id: 1,
    createdAt: '2026-12-06T10:00:00Z',
    actor: 'Anna',
    actorMemberId: null,
    action: 'updated',
    entityType: 'entry',
    entityId: 'e1',
    before: null,
    after: null,
    ...partial,
  } as AuditEvent;
}

const entry = (over: Record<string, unknown> = {}) => ({ description: 'Cena', type: 'expense', totalCents: 1000, deletedAt: null, ...over });
const noFilters: AuditFilters = { entityType: '', action: '', actorMemberId: '', from: '', to: '' };
const result = (over: Partial<RevertResult> = {}): RevertResult => ({
  dryRun: false,
  entriesRestored: 0,
  entriesDeleted: 0,
  membersRestored: 0,
  membersDeleted: 0,
  membersArchived: 0,
  groupRestored: false,
  skipped: [],
  eventIds: [],
  ...over,
});

describe('isRevertable', () => {
  it('movimenti: ogni evento; membri: non gli eventi delle chiavi', () => {
    for (const action of ['created', 'imported', 'updated', 'deleted', 'restored', 'reverted'] as const)
      expect(isRevertable(ev({ action }))).toBe(true);
    for (const action of ['created', 'updated', 'deleted', 'reverted'] as const)
      expect(isRevertable(ev({ entityType: 'member', action }))).toBe(true);
    for (const action of ['memberKeyAdded', 'memberKeyRemoved', 'memberKeysReset'] as const)
      expect(isRevertable(ev({ entityType: 'member', action }))).toBe(false);
  });

  it('import: solo con batchId, e non il riepilogo di un annullamento', () => {
    expect(isRevertable(ev({ entityType: 'import', action: 'imported', batchId: 'b1' }))).toBe(true);
    expect(isRevertable(ev({ entityType: 'import', action: 'imported', batchId: null }))).toBe(false);
    expect(isRevertable(ev({ entityType: 'import', action: 'imported' }))).toBe(false);
    expect(isRevertable(ev({ entityType: 'import', action: 'reverted', batchId: 'b2' }))).toBe(false);
  });

  it("gruppo: solo dall'amministrazione e solo le modifiche con prima e dopo", () => {
    const updated = ev({ entityType: 'group', action: 'updated', before: { name: 'A' }, after: { name: 'B' } });
    expect(isRevertable(updated)).toBe(false);
    expect(isRevertable(updated, true)).toBe(true);
    expect(isRevertable(ev({ entityType: 'group', action: 'created', after: { name: 'A' } }), true)).toBe(false);
    expect(isRevertable(ev({ entityType: 'group', action: 'tokenRotated' }), true)).toBe(false);
    // Riepilogo di «riporta il gruppo a una data»: non ha un "prima".
    expect(isRevertable(ev({ entityType: 'group', action: 'reverted', after: { revertTo: '2026-12-01T00:00:00Z' } }), true)).toBe(false);
  });
});

describe('describeHistoryEvent', () => {
  it('lascia invariati gli eventi che non sono annullamenti', () => {
    const view = describeHistoryEvent(ev({ before: entry(), after: entry({ totalCents: 2000 }) }), 'EUR');
    expect(view.summary).toBe('ha modificato la spesa');
    expect(view.changes.map((c) => c.label)).toEqual(['Totale']);
  });

  it('movimento: distingue eliminato, ripristinato e riportato a prima (con il confronto)', () => {
    const deleted = describeHistoryEvent(ev({ action: 'reverted', before: entry(), after: entry({ deletedAt: '2026-12-06T10:00:00Z' }) }), 'EUR');
    expect(deleted.summary).toBe('ha annullato una modifica: eliminato la spesa');
    expect(deleted.icon).toBe('trash');
    const restored = describeHistoryEvent(ev({ action: 'reverted', before: entry({ deletedAt: 'x' }), after: entry() }), 'EUR');
    expect(restored.summary).toBe('ha annullato una modifica: ripristinato la spesa');
    const back = describeHistoryEvent(ev({ action: 'reverted', before: entry({ totalCents: 3000 }), after: entry() }), 'EUR');
    expect(back.summary).toBe("ha riportato a com'era prima la spesa");
    expect(back.subject).toBe('Cena');
    expect(back.changes).toHaveLength(1);
    expect(back.changes[0].label).toBe('Totale');
  });

  it('membro, import e gruppo', () => {
    const m = { name: 'Bruno', isArchived: false };
    expect(describeHistoryEvent(ev({ entityType: 'member', action: 'reverted', before: m, after: null }), 'EUR').summary).toBe(
      "ha annullato l'aggiunta del membro",
    );
    expect(describeHistoryEvent(ev({ entityType: 'member', action: 'reverted', before: null, after: m }), 'EUR').summary).toBe(
      'ha riportato nel gruppo il membro',
    );
    const renamed = describeHistoryEvent(ev({ entityType: 'member', action: 'reverted', before: { ...m, name: 'B' }, after: m }), 'EUR');
    expect(renamed.summary).toBe("ha riportato a com'era prima il membro");
    expect(renamed.changes).toEqual([{ label: 'Nome', before: 'B', after: 'Bruno' }]);

    const imp = describeHistoryEvent(
      ev({ entityType: 'import', action: 'reverted', before: { imported: 3 }, after: { entriesDeleted: 2, entriesSkipped: 1, membersDeleted: 0, membersArchived: 2 } }),
      'EUR',
    );
    expect(imp.summary).toBe("ha annullato un'importazione");
    expect(imp.details).toEqual(['2 movimenti eliminati', '1 movimento saltato', '2 membri archiviati']);

    const to = describeHistoryEvent(
      ev({
        entityType: 'group',
        action: 'reverted',
        actor: 'admin',
        after: { revertTo: '2026-12-01T09:30:00Z', entriesRestored: 1, entriesDeleted: 2, membersRestored: 0, membersDeleted: 1, membersArchived: 0 },
      }),
      'EUR',
    );
    expect(to.summary).toMatch(/^ha riportato il gruppo al 1 dic 2026/);
    expect(to.details).toEqual(['1 movimento riportato a prima', '2 movimenti eliminati', '1 membro eliminato']);
    const group = describeHistoryEvent(ev({ entityType: 'group', action: 'reverted', before: { name: 'B' }, after: { name: 'A' } }), 'EUR');
    expect(group.summary).toBe('ha annullato una modifica del gruppo');
    expect(group.changes).toEqual([{ label: 'Nome', before: 'B', after: 'A' }]);
  });
});

describe('revertPrompt e revertSummary', () => {
  it('la conferma dice che cosa succede davvero', () => {
    expect(revertPrompt(ev({ action: 'created', after: entry() }))).toMatchObject({ title: "Annullare l'aggiunta di «Cena»?", danger: true });
    expect(revertPrompt(ev({ before: entry(), after: entry() })).title).toBe("Riportare «Cena» a com'era prima?");
    expect(revertPrompt(ev({ entityType: 'member', action: 'deleted', before: { name: 'Zoe' } })).confirmLabel).toBe('Ricrea il membro');
    expect(revertPrompt(ev({ entityType: 'member', action: 'created', after: { name: 'Zoe' } })).danger).toBe(true);
    expect(revertPrompt(ev({ entityType: 'import', action: 'imported', batchId: 'b' })).confirmLabel).toBe("Annulla l'importazione");
  });

  it('riepilogo con i conteggi e gli elementi saltati', () => {
    expect(revertSummary(result({ entriesRestored: 1 }))).toBe('Annullato: 1 movimento riportato a prima.');
    expect(
      revertSummary(
        result({ entriesDeleted: 2, membersArchived: 1, skipped: [{ entityType: 'entry', entityId: 'x', label: 'Museo', reason: 'Modificato' }] }),
      ),
    ).toBe('Annullato: 2 movimenti eliminati, 1 membro archiviato. 1 elemento saltato.');
    expect(revertSummary(result())).toBe('Non è cambiato nulla.');
  });
});

describe('filtri dello storico', () => {
  it('i giorni diventano istanti locali: "al" comprende tutto il giorno', () => {
    expect(dayBoundary('2026-12-06')).toBe(new Date(2026, 11, 6).toISOString());
    expect(dayBoundary('2026-12-31', true)).toBe(new Date(2027, 0, 1).toISOString());
    expect(dayBoundary('')).toBeUndefined();
    expect(dayBoundary('boh')).toBeUndefined();
    expect(auditQuery(noFilters)).toEqual({ entityType: undefined, action: undefined, actorMemberId: undefined, from: undefined, to: undefined });
    expect(auditQuery({ ...noFilters, entityType: 'entry', action: 'reverted', actorMemberId: 'm1', from: '2026-12-01', to: '2026-12-01' })).toEqual({
      entityType: 'entry',
      action: 'reverted',
      actorMemberId: 'm1',
      from: new Date(2026, 11, 1).toISOString(),
      to: new Date(2026, 11, 2).toISOString(),
    });
  });

  it('senza rete gli stessi filtri si applicano alle attività salvate', () => {
    const at = (d: Date) => d.toISOString();
    const events = [
      ev({ id: 1, action: 'created', actorMemberId: 'm1', createdAt: at(new Date(2026, 11, 1, 12)) }),
      ev({ id: 2, action: 'reverted', actorMemberId: 'm2', createdAt: at(new Date(2026, 11, 2, 23, 59)) }),
      ev({ id: 3, action: 'updated', entityType: 'member', actorMemberId: 'm1', createdAt: at(new Date(2026, 11, 3, 0, 0)) }),
    ];
    const ids = (f: Partial<AuditFilters>) => filterAudit(events, { ...noFilters, ...f }).map((e) => e.id);
    expect(ids({})).toEqual([1, 2, 3]);
    expect(ids({ entityType: 'entry' })).toEqual([1, 2]);
    expect(ids({ action: 'reverted' })).toEqual([2]);
    expect(ids({ actorMemberId: 'm1' })).toEqual([1, 3]);
    expect(ids({ from: '2026-12-02' })).toEqual([2, 3]);
    expect(ids({ to: '2026-12-02' })).toEqual([1, 2]);
    expect(ids({ from: '2026-12-02', to: '2026-12-02', actorMemberId: 'm1' })).toEqual([]);
  });
});
