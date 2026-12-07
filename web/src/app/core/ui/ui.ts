import { Injectable, signal } from '@angular/core';

/** Spiegazione accanto ai pulsanti di modifica disattivati quando manca la rete. */
export function offlineHintText(): string {
  return $localize`:@@common.offlineHint:Sei offline: le modifiche si possono fare quando torna la rete.`;
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'success' | 'error';
  action?: { label: string; run: () => void };
}

/** Testo da mostrare per un errore: il messaggio dell'Error (es. ApiError dal server), altrimenti `fallback`. */
export function messageOf(e: unknown, fallback = $localize`:@@core.ui.error:Errore.`): string {
  return e instanceof Error ? e.message : fallback;
}

/** Messaggi brevi in basso (aria-live). */
@Injectable({ providedIn: 'root' })
export class Toasts {
  readonly items = signal<Toast[]>([]);
  private next = 1;

  show(text: string, kind: Toast['kind'] = 'info', action?: Toast['action'], ms = 4500): void {
    const id = this.next++;
    this.items.update((list) => [...list.slice(-1), { id, text, kind, action }]);
    setTimeout(() => this.dismiss(id), action ? ms + 3000 : ms);
  }

  error(e: unknown): void {
    this.show(messageOf(e, $localize`:@@core.ui.somethingWentWrong:Qualcosa è andato storto.`), 'error');
  }

  dismiss(id: number): void {
    this.items.update((list) => list.filter((t) => t.id !== id));
  }
}

export interface ConfirmRequest {
  title: string;
  message?: string;
  confirmLabel: string;
  danger?: boolean;
  /** Testo da riscrivere esattamente per abilitare la conferma (es. nome del gruppo). */
  requireText?: string;
}

interface PendingConfirm extends ConfirmRequest {
  resolve: (ok: boolean) => void;
}

/** Finestra di conferma (elemento <dialog> nativo, una sola per l'app). */
@Injectable({ providedIn: 'root' })
export class Confirm {
  readonly pending = signal<PendingConfirm | null>(null);

  ask(request: ConfirmRequest): Promise<boolean> {
    this.pending()?.resolve(false);
    return new Promise((resolve) => this.pending.set({ ...request, resolve }));
  }

  close(ok: boolean): void {
    const p = this.pending();
    this.pending.set(null);
    p?.resolve(ok);
  }
}

/** Copia negli appunti; false se il browser non lo permette. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Valore di un evento di input (evita $any nei template). */
export function inputValue(e: Event): string {
  return (e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
}

export function inputChecked(e: Event): boolean {
  return (e.target as HTMLInputElement).checked;
}
