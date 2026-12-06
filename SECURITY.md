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
- Header: CSP stretta senza `unsafe-inline`/`unsafe-eval`, HSTS, `nosniff`, `Referrer-Policy:
  no-referrer`, `Permissions-Policy`, COOP/CORP `same-origin`, `X-Robots-Tag: noindex`, niente `Server`.
  Nessun cookie e nessun CORS.
- Storico `audit_events` append-only anche in database (trigger).
- Nei log non finiscono token, header `Authorization` né corpi delle richieste.
- Immagine chiseled senza shell, utente non root, compatibile con filesystem in sola lettura.
