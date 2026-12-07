/// <reference types="@angular/localize" />

import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { PendingLink, appConfig } from './app/app.config';
import { consumeLinkToken } from './app/core/group/link';
import { SOURCE_LANGUAGE, loadLanguage, pickLanguage } from './app/core/i18n/language';
import { applyTheme, readTheme } from './app/core/ui/theme';

applyTheme(readTheme());

// Prima di tutto il resto: il token del link (/g#<token>) esce subito dalla barra degli indirizzi.
// I link aperti dopo l'avvio nella stessa scheda (hashchange) li consuma linkWatcher in app.config.ts.
const link = consumeLinkToken(location, history, localStorage);

function start(): void {
  bootstrapApplication(App, appConfig(new PendingLink(link))).catch(() => {
    document.body.textContent = $localize`:@@app.startFailed:Impossibile avviare PandaCount. Ricarica la pagina.`;
  });
}

// Lingua: l'italiano (sorgente) parte subito, senza richieste. Un'altra lingua, quando ci sarà, si carica
// prima dell'avvio con loadTranslations(); se la traduzione non arriva si parte comunque in italiano.
const lang = pickLanguage(navigator.languages ?? []);
if (lang === SOURCE_LANGUAGE) start();
else
  void loadLanguage(lang)
    .catch(() => undefined)
    .then(start);
