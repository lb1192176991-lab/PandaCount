import type { WritableSignal } from '@angular/core';
import { ApiError } from '../core/http/api';
import { messageOf } from '../core/ui/ui';

/** Testo di un errore dell'amministrazione: il 401 vuol dire token non più valido (es. cambiato sul server). */
export function adminErrorMessage(e: unknown): string {
  if (e instanceof ApiError && e.status === 401) return $localize`:@@admin.action.invalidToken:Token di amministrazione non valido: esci e rientra.`;
  return messageOf(e);
}

/**
 * Esegue un'azione dell'amministrazione: `busy` acceso finché dura, `error` azzerato prima e riempito con il
 * testo dell'errore (`messageFor`, di norma adminErrorMessage). Restituisce undefined se l'azione fallisce.
 */
export async function adminAction<T>(
  state: { busy: WritableSignal<boolean>; error: WritableSignal<string> },
  fn: () => Promise<T>,
  messageFor: (e: unknown) => string = adminErrorMessage,
): Promise<T | undefined> {
  state.busy.set(true);
  state.error.set('');
  try {
    return await fn();
  } catch (e) {
    state.error.set(messageFor(e));
    return undefined;
  } finally {
    state.busy.set(false);
  }
}
