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
  Angular (`trusted-types angular angular#bundler`), HSTS, `nosniff`, `Referrer-Policy:
  no-referrer`, `Permissions-Policy`, COOP/CORP `same-origin`, `X-Robots-Tag: noindex`, niente `Server`.
  Nessun CORS. Un solo cookie, e solo con le passkey attive: la sessione verificata descritta sotto.
- Storico `audit_events` append-only anche in database (trigger).
- Nei log non finiscono token, header `Authorization` né corpi delle richieste.
- Pipeline: `npm ci` con `package-lock.json`, `npm audit` (soglia high), CodeQL per C# e TypeScript,
  Dependabot anche per npm.
- Immagine chiseled senza shell, utente non root, compatibile con filesystem in sola lettura.

## Passkey (facoltative)

Senza passkey il nome scelto in «Chi sei?» non è un'identità: chi ha il link può scegliere qualunque nome.
Con `Passkeys__RpId` configurato un membro può proteggere il proprio nome con una passkey (WebAuthn,
libreria Fido2NetLib).

- **Cosa garantisce.** Un nome protetto si usa solo con una sessione verificata di quel membro: senza, ogni
  richiesta con `X-PandaCount-Member` di quel membro risponde `403` (`code: passkey_required`). Gli eventi
  dello storico fatti con la sessione verificata hanno `actorVerified: true`.
- **Cosa non garantisce.** I permessi non cambiano: chi ha il link, con un altro nome o come `anonimo`, può
  ancora modificare tutto, anche rinominare, archiviare o eliminare un membro protetto (lo storico dice chi
  l'ha fatto, e non può dirlo con il nome protetto). La prima passkey di un nome la registra chiunque abbia il
  link («primo che arriva»): il rimedio, come per un dispositivo perso, è l'azzeramento dall'amministrazione.
  Non ci sono PIN né altri modi di recupero.
- **Cerimonie.** Challenge casuale generata dal server, salvata in database, valida 5 minuti e **una volta
  sola** (viene eliminata prima della verifica, anche se poi la verifica fallisce), legata a gruppo, membro e
  tipo (registrazione o accesso). `userVerification: required` in registrazione e in accesso. Origine e RP ID
  verificati contro `Passkeys__Origins` e `Passkeys__RpId`; solo HTTPS (`http://localhost` solo se indicato,
  per sviluppo e test). Contatore di firma verificato dalla libreria: un contatore che torna indietro
  (autenticatore clonato) fa fallire l'accesso. Nessuna attestazione richiesta (`none`).
- **Isolamento tra gruppi.** Credenziali, challenge e sessioni hanno l'id del gruppo e passano dagli stessi
  filtri delle altre tabelle: una passkey o una sessione di un gruppo non vale in un altro. L'id utente
  WebAuthn è l'id del membro, non contiene il token del gruppo.
- **Sessione.** Dopo la verifica il server crea un token casuale da 256 bit e ne salva solo l'hash SHA-256;
  il browser lo riceve nel cookie `__Host-pandacount-pk-<id gruppo>`: `HttpOnly` (JavaScript non lo legge:
  un XSS non lo può portare via), `Secure`, `SameSite=Strict`, `Path=/`, senza `Domain`. Dura
  `Passkeys__SessionDays` giorni (default 30) ed è revocabile dal server: uscita, rimozione della passkey usata per entrare,
  azzeramento dall'amministrazione, nuovo link del gruppo, eliminazione del membro o del gruppo. Solo se è
  configurata un'origine `http://localhost` il cookie di quelle richieste si chiama `pandacount-pk-dev-<id
  gruppo>` e non ha `Secure`.
- **Perché il cookie non riapre il CSRF.** Il cookie da solo non autorizza nulla: ogni richiesta a `/api/*`
  deve avere anche `Authorization: Bearer <token del gruppo>`, che il browser non aggiunge mai da solo e che
  un altro sito non conosce e non può impostare (nessun CORS: una richiesta cross-origin con quell'header non
  passa il preflight). Il cookie aggiunge un controllo a quello del token, non lo sostituisce. `SameSite=Strict`
  è una seconda barriera: il cookie non parte in nessuna richiesta avviata da un altro sito.
- **Limiti di richieste.** Gli endpoint delle cerimonie hanno un limite dedicato per token del gruppo e IP
  (`Passkeys__RequestsPerMinute`), oltre ai limiti generali.
- **Log e storico.** Nei log non finiscono credenziali, chiavi pubbliche, challenge, cookie né risposte
  dell'autenticatore; una verifica fallita produce un Warning con il solo motivo. Registrazione, rimozione e
  azzeramento delle passkey sono eventi dello storico (`passkeyRegistered`, `passkeyRemoved`, `passkeysReset`).
- **Header.** Con le passkey attive `Permissions-Policy` consente `publickey-credentials-create` e
  `publickey-credentials-get` solo a `self`; senza, restano vietate. La CSP non cambia.
- **Dati salvati.** Id della credenziale, chiave pubblica, contatore, nome dato dall'utente, trasporti, flag
  di backup, date. Nessun dato biometrico: quello non lascia il dispositivo.
