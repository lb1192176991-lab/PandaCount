import { type ApplicationConfig, InjectionToken, provideBrowserGlobalErrorListeners } from '@angular/core';
import { APP_BASE_HREF } from '@angular/common';
import { provideRouter, withComponentInputBinding, withInMemoryScrolling } from '@angular/router';
import { routes } from './app.routes';

/** Token letto dal fragment del link prima dell'avvio (vedi main.ts). Solo in memoria. */
export interface PendingLink {
  token: string | null;
}
export const PENDING_LINK = new InjectionToken<PendingLink>('PENDING_LINK', {
  providedIn: 'root',
  factory: () => ({ token: null }),
});

export function appConfig(pending: PendingLink): ApplicationConfig {
  return {
    providers: [
      provideBrowserGlobalErrorListeners(),
      provideRouter(routes, withComponentInputBinding(), withInMemoryScrolling({ scrollPositionRestoration: 'enabled' })),
      // Niente <base href> in index.html: la CSP ha base-uri 'none'. Script e stili usano URL assoluti (deployUrl).
      { provide: APP_BASE_HREF, useValue: '/' },
      { provide: PENDING_LINK, useValue: pending },
    ],
  };
}
