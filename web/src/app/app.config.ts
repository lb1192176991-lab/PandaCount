import {
  type ApplicationConfig,
  DestroyRef,
  InjectionToken,
  inject,
  isDevMode,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
  signal,
} from '@angular/core';
import { APP_BASE_HREF } from '@angular/common';
import { NavigationEnd, Router, provideRouter, withComponentInputBinding, withInMemoryScrolling } from '@angular/router';
import { provideServiceWorker } from '@angular/service-worker';
import { NEVER } from 'rxjs';
import { routes } from './app.routes';
import { type LinkFragment, watchLinkFragments } from './core/group/link';
import { InstallPrompt } from './core/pwa/install-prompt';
import { SW_SCRIPT, registerServiceWorker } from './core/pwa/sw-register';

/**
 * Link aperto (/g#<token>) in attesa di verifica: letto all'avvio in main.ts o dopo, a ogni hashchange o
 * navigazione verso /g. Solo in memoria; la pagina /g lo prende con take() e lo cancella.
 */
export class PendingLink {
  /** Incrementato a ogni nuovo link: la pagina /g, se è già aperta, lo rilegge. */
  readonly arrivals = signal(0);
  private link: LinkFragment | null;

  constructor(initial: LinkFragment | null = null) {
    this.link = initial;
  }

  put(link: LinkFragment): void {
    this.link = link;
    this.arrivals.update((n) => n + 1);
  }

  take(): LinkFragment | null {
    const link = this.link;
    this.link = null;
    return link;
  }
}

export const PENDING_LINK = new InjectionToken<PendingLink>('PENDING_LINK', {
  providedIn: 'root',
  factory: () => new PendingLink(),
});

/** Consuma il fragment dei link aperti dopo l'avvio e porta alla pagina /g che li verifica. */
function linkWatcher(): void {
  const router = inject(Router);
  const pending = inject(PENDING_LINK);
  const check = watchLinkFragments(window, location, history, localStorage, (link) => {
    pending.put(link);
    // Anche il router dimentica il fragment: la sua URL corrente torna /g senza token.
    void router.navigateByUrl('/g', { replaceUrl: true });
  });
  const sub = router.events.subscribe((e) => {
    if (e instanceof NavigationEnd) check();
  });
  inject(DestroyRef).onDestroy(() => sub.unsubscribe());
}

/** PWA: ascolta subito `beforeinstallprompt` (arriva presto) e, solo in produzione, registra il service worker. */
function pwaSetup(): void {
  inject(InstallPrompt);
  if (!isDevMode()) registerServiceWorker();
}

export function appConfig(pending: PendingLink): ApplicationConfig {
  return {
    providers: [
      provideBrowserGlobalErrorListeners(),
      provideRouter(routes, withComponentInputBinding(), withInMemoryScrolling({ scrollPositionRestoration: 'enabled' })),
      // Niente <base href> in index.html: la CSP ha base-uri 'none'. Script e stili usano URL assoluti (deployUrl).
      { provide: APP_BASE_HREF, useValue: '/' },
      { provide: PENDING_LINK, useValue: pending },
      provideAppInitializer(linkWatcher),
      // Service worker di Angular (cache dei file dell'app, avviso di versione nuova) solo in produzione.
      // La registrazione la fa registerServiceWorker con un URL Trusted Types: quella di Angular passa una
      // stringa, che la CSP (require-trusted-types-for 'script') rifiuta. NEVER = Angular non registra.
      provideServiceWorker(SW_SCRIPT, { enabled: !isDevMode(), registrationStrategy: () => NEVER }),
      provideAppInitializer(pwaSetup),
    ],
  };
}
