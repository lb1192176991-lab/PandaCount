import { Injectable, computed, signal } from '@angular/core';

/** L'invito all'installazione è stato chiuso su questo dispositivo: non si ripropone. */
export const INSTALL_DISMISSED_KEY = 'pandacount.installDismissed';

/** Evento `beforeinstallprompt` di Chrome ed Edge (non è nei tipi standard del DOM). */
export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallMode = 'prompt' | 'ios' | null;

/**
 * Cosa mostrare: il pulsante "Installa" dove il browser offre l'installazione, le istruzioni su iPhone e
 * iPad (dove non c'è un'API), niente se l'app è già installata o l'invito è stato chiuso.
 */
export function installMode(env: { standalone: boolean; dismissed: boolean; promptAvailable: boolean; ios: boolean }): InstallMode {
  if (env.standalone || env.dismissed) return null;
  if (env.promptAvailable) return 'prompt';
  return env.ios ? 'ios' : null;
}

/** iPhone, iPod e iPad (che da iPadOS 13 si presenta come un Mac, ma con lo schermo tattile). */
export function isIos(nav: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'>): boolean {
  return /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
}

/** L'app è aperta come app installata (non in una scheda del browser). */
export function isStandalone(win: Pick<Window, 'matchMedia'>, nav: Navigator): boolean {
  const media = typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches;
  return media || (nav as Navigator & { standalone?: boolean }).standalone === true;
}

function readDismissed(storage: Storage): boolean {
  try {
    return storage.getItem(INSTALL_DISMISSED_KEY) !== null;
  } catch {
    return false;
  }
}

/** Invito all'installazione: va creato all'avvio, perché `beforeinstallprompt` arriva presto e una volta sola. */
@Injectable({ providedIn: 'root' })
export class InstallPrompt {
  private readonly storage: Storage = localStorage;
  private event: BeforeInstallPromptEvent | null = null;
  private readonly promptAvailable = signal(false);
  private readonly dismissed = signal(readDismissed(this.storage));
  private readonly standalone = signal(isStandalone(window, navigator));
  private readonly ios = isIos(navigator);

  readonly mode = computed(() =>
    installMode({ standalone: this.standalone(), dismissed: this.dismissed(), promptAvailable: this.promptAvailable(), ios: this.ios }),
  );

  constructor() {
    window.addEventListener('beforeinstallprompt', (e) => {
      // Niente barra automatica del browser: l'invito lo mostra l'app, dentro il gruppo.
      e.preventDefault();
      this.event = e as BeforeInstallPromptEvent;
      this.promptAvailable.set(true);
    });
    window.addEventListener('appinstalled', () => {
      this.event = null;
      this.promptAvailable.set(false);
      this.standalone.set(true);
    });
  }

  /** Apre la finestra di installazione del browser (va chiamato da un tocco). */
  async install(): Promise<void> {
    const event = this.event;
    if (!event) return;
    // L'evento vale per una sola richiesta.
    this.event = null;
    this.promptAvailable.set(false);
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice.outcome === 'dismissed') this.dismiss();
    } catch {
      // Richiesta già usata o rifiutata dal browser.
    }
  }

  /** Chiude l'invito e lo ricorda: non viene riproposto. */
  dismiss(): void {
    this.dismissed.set(true);
    try {
      this.storage.setItem(INSTALL_DISMISSED_KEY, new Date().toISOString());
    } catch {
      // localStorage pieno o non disponibile: l'invito resta chiuso fino al prossimo avvio.
    }
  }
}
