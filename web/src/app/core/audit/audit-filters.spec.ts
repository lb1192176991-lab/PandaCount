import type { AuditEvent } from '../http/api';
import { type AuditFilters, auditQuery, dayBoundary, filterAudit } from './audit-filters';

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

const noFilters: AuditFilters = { entityType: '', action: '', actorMemberId: '', from: '', to: '' };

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
