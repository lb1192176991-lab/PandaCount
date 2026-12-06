import { type ApplicationConfig, InjectionToken, provideBrowserGlobalErrorListeners } from '@angular/core';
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
      { provide: PENDING_LINK, useValue: pending },
    ],
  };
}
