import type { AuditEvent } from '../http/api';
import { describeEvent } from './audit';

const memberEvent = (before: unknown, after: unknown): AuditEvent =>
  ({ id: 7, createdAt: '2026-12-06T10:00:00Z', actor: 'Bruno', action: 'updated', entityType: 'member', entityId: 'b', before, after }) as AuditEvent;

describe('describeEvent: dati di pagamento dei membri', () => {
  it('mostra i campi dei dati di pagamento cambiati', () => {
    const view = describeEvent(
      memberEvent(
        { id: 'b', name: 'Bruno', isArchived: false, payment: { iban: null, paypalMe: 'bruno82', note: null } },
        { id: 'b', name: 'Bruno', isArchived: false, payment: { iban: 'IT60X0542811101000000123456', paypalMe: 'bruno82', note: 'Contanti' } },
      ),
      'EUR',
    );
    expect(view.summary).toBe('ha modificato il membro');
    expect(view.subject).toBe('Bruno');
    expect(view.changes).toEqual([
      { label: 'IBAN', before: '—', after: 'IT60X0542811101000000123456' },
      { label: 'Nota per i pagamenti', before: '—', after: 'Contanti' },
    ]);
  });

  it('gli snapshot più vecchi senza «payment» non fanno comparire modifiche finte', () => {
    const view = describeEvent(
      memberEvent({ id: 'b', name: 'Bruno', isArchived: false }, { id: 'b', name: 'Bruno B.', isArchived: false, payment: { iban: null, paypalMe: null, note: null } }),
      'EUR',
    );
    expect(view.changes).toEqual([{ label: 'Nome', before: 'Bruno', after: 'Bruno B.' }]);
  });
});
