# Sicurezza

## Segnalare una vulnerabilità

Non aprire una issue pubblica. Usa la segnalazione privata di GitHub
("Security" → "Report a vulnerability") su questo repository. Rispondo appena possibile.

## Modello di sicurezza in breve

PandaCount è esposto su internet e non ha account: chi ha il link di un gruppo entra.

- Ogni gruppo ha un token casuale da 256 bit (CSPRNG, base64url). In database c'è solo il suo hash
  SHA-256; il token in chiaro esiste solo nella risposta di creazione o rotazione.
- Il link è `/g#<token>`: il token sta nel fragment, quindi non arriva al server, ai log del proxy
  né nel `Referer`. Il client lo manda come `Authorization: Bearer`.
- L'amministrazione (`/api/admin/*`) usa un segreto separato (`Admin__Token`, almeno 32 caratteri),
  confrontato a tempo costante.
- Ogni query è filtrata sul gruppo ricavato dal token; un id di un altro gruppo risponde 404.
- Rate limiting: tentativi con token sbagliato per IP (IPv6: per /64; un token valido passa sempre),
  richieste per token, import/export. `X-Forwarded-For` è accettato solo dai proxy in `Proxy__KnownNetworks`.
- L'immagine pubblicata è la stessa scansionata da Trivy: push per digest, scansione del digest,
  solo dopo i tag. Nelle pull request la pipeline non ha permessi di scrittura.
- Frontend: il token del gruppo si legge dal fragment, si toglie subito dalla barra con
  `history.replaceState`, si verifica con `/api/me` e solo allora si salva in `localStorage`; non va mai
  in URL né nella console. Gli export si scaricano con `fetch` e l'header `Authorization`. Il token di
  amministrazione resta solo nella memoria della pagina `/admin` (mai `localStorage`/`sessionStorage`).
  Nessun `innerHTML` né `bypassSecurityTrust*`: i dati sono sempre testo. `scripts/check-security.mjs` (lint in CI) vieta anche attributi `style`, URL con binding (`[href]`, `[attr.href]`...), `setAttribute`, `window.open` e navigazioni con `location`, con eccezioni esplicite e motivate.
- Header: CSP stretta senza `unsafe-inline`/`unsafe-eval`, Trusted Types limitati alle policy di
  Angular e a quella che registra il service worker (`trusted-types angular angular#bundler pandacount#sw`;
  `pandacount#sw` restituisce solo l'URL costante `/ngsw-worker.js`), HSTS, `nosniff`, `Referrer-Policy:
  no-referrer`, `Permissions-Policy`, COOP/CORP `same-origin`, `X-Robots-Tag: noindex`, niente `Server`.
  Nessun cookie e nessun CORS.
- Uso offline (PWA): il service worker mette in cache solo i file dell'app; le chiamate a `/api` hanno
  l'header `ngsw-bypass` e non passano dal worker, quindi nessuna risposta con dati del gruppo finisce in
  Cache Storage. I dati dell'ultima sincronizzazione stanno in IndexedDB, separati per gruppo, e vengono
  eliminati con "Rimuovi dal dispositivo" e quando il server rifiuta il link (401). Chi ha in mano il
  dispositivo sbloccato li vede anche se il link è stato revocato mentre era offline: è lo stesso livello
  di fiducia del token, che è già in `localStorage`.
- Storico `audit_events` append-only anche in database (trigger).
- Nei log non finiscono token, header `Authorization` né corpi delle richieste.
- Pipeline: `npm ci` con `package-lock.json`, `npm audit` (soglia high), CodeQL per C# e TypeScript,
  Dependabot anche per npm.
- Immagine chiseled senza shell, utente non root, compatibile con filesystem in sola lettura.
