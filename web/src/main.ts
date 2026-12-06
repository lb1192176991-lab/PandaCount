import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';
import { consumeLinkToken } from './app/core/device-groups';
import { applyTheme, readTheme } from './app/core/theme';

applyTheme(readTheme());

// Prima di tutto il resto: il token del link (/g#<token>) esce subito dalla barra degli indirizzi.
const token = consumeLinkToken(location, history, localStorage);

bootstrapApplication(App, appConfig({ token })).catch(() => {
  document.body.textContent = 'Impossibile avviare PandaCount. Ricarica la pagina.';
});
