import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { PendingLink, appConfig } from './app/app.config';
import { consumeLinkToken } from './app/core/device-groups';
import { applyTheme, readTheme } from './app/core/theme';

applyTheme(readTheme());

// Prima di tutto il resto: il token del link (/g#<token>) esce subito dalla barra degli indirizzi.
// I link aperti dopo l'avvio nella stessa scheda (hashchange) li consuma linkWatcher in app.config.ts.
const link = consumeLinkToken(location, history, localStorage);

bootstrapApplication(App, appConfig(new PendingLink(link))).catch(() => {
  document.body.textContent = 'Impossibile avviare PandaCount. Ricarica la pagina.';
});
