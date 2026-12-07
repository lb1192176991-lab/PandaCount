import type { MemberKey } from '../core/http/api';
import { removeKeyPrompt } from './key-removal';

const key = (over: Partial<MemberKey>): MemberKey => ({ id: 'k1', kind: 'device', label: null, isCurrent: false, ...over }) as MemberKey;

describe('removeKeyPrompt', () => {
  it('link personale non ancora usato', () => {
    expect(removeKeyPrompt(key({ kind: 'link' }), 'Anna', false)).toMatchObject({ title: 'Eliminare il link personale?', confirmLabel: 'Elimina' });
  });

  it("l'ultimo dispositivo libera il nome, anche se è questo", () => {
    expect(removeKeyPrompt(key({ isCurrent: true }), 'Anna', true)).toMatchObject({
      title: 'Togliere la protezione da «Anna»?',
      confirmLabel: 'Togli la protezione',
    });
  });

  it('questo dispositivo, oppure un altro con o senza nome', () => {
    expect(removeKeyPrompt(key({ isCurrent: true }), 'Anna', false)).toMatchObject({ confirmLabel: 'Togli questo dispositivo' });
    expect(removeKeyPrompt(key({ label: 'Tablet' }), 'Anna', false)).toMatchObject({
      title: 'Togliere «Tablet»?',
      message: 'Da quel dispositivo non si potrà più usare «Anna».',
    });
    expect(removeKeyPrompt(key({}), 'Anna', false).title).toBe('Togliere il dispositivo?');
  });

  it('sono tutte conferme pericolose', () => {
    for (const [k, last] of [
      [key({ kind: 'link' }), false],
      [key({}), true],
      [key({ isCurrent: true }), false],
      [key({}), false],
    ] as const) {
      expect(removeKeyPrompt(k, 'Anna', last).danger).toBe(true);
    }
  });
});
