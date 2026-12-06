# PandaCount

Alternativa self-hosted a Tricount per dividere le spese di un gruppo di amici.
Backend ASP.NET Core (.NET 10) + PostgreSQL; il frontend (Angular, cartella `web/`) è servito dallo
stesso processo. Un solo container, porta 8080.

- Più gruppi, ognuno con il suo link `https://<host>/g#<token>`; i gruppi si creano dall'amministrazione.
- Movimenti (spese, trasferimenti, entrate) con divisione in parti uguali, importi esatti o quote.
- Saldi, rimborsi suggeriti, storico di tutte le modifiche, import da Tricount, export JSON/CSV.
- Passkey facoltativa per proteggere il proprio nome (vedi [Passkey](#passkey)).

Documentazione dell'API: [`docs/api.md`](docs/api.md) e [`docs/openapi.json`](docs/openapi.json).
Sicurezza: [`SECURITY.md`](SECURITY.md).

## Struttura

```text
PandaCount.sln
src/PandaCount.Api      API, migrazioni EF Core, file statici del frontend (wwwroot)
src/PandaCount.Shared   DTO e contratti dell'API, calcolo delle divisioni
tests/PandaCount.Tests  test xUnit (unitari e di integrazione su Postgres vero)
docs/                   api.md e openapi.json (contratto per il client TypeScript)
web/                    frontend Angular 22 (servito dall'API da wwwroot)
```

## Sviluppo in locale

Servono .NET SDK 10 e Docker (per Postgres).

```bash
# 1. Postgres di sviluppo (utente/password/database: pandacount)
docker compose up -d db

# 2. API su http://localhost:8080 (ambiente Development: usa appsettings.Development.json)
dotnet run --project src/PandaCount.Api
```

Le migrazioni vengono applicate all'avvio. All'inizio non esiste nessun gruppo: crealo con il
token di amministrazione di sviluppo (`appsettings.Development.json`):

```bash
curl -s -X POST http://localhost:8080/api/admin/groups \
  -H "Authorization: Bearer sviluppo-locale-token-admin-0123456789" \
  -H "Content-Type: application/json" \
  -d '{"name":"Vacanze"}'
```

La risposta contiene `link.linkPath` (`/g#<token>`): aprilo nel browser (`http://localhost:8080/g#...`).
**Il link compare solo in questa risposta**; se lo perdi, rigeneralo con
`POST /api/admin/groups/{id}/rotate-token`.

In sviluppo l'OpenAPI è su `http://localhost:8080/openapi/v1.json`.

Per provare l'immagine come in produzione (filesystem in sola lettura, `cap_drop: ALL`):

```bash
docker compose up --build
```

### Test

I test di integrazione creano e cancellano un database per ogni caso: serve un utente Postgres
che possa creare database. La connessione di base si passa con `PANDACOUNT_TEST_CONNECTION`
(default `Host=localhost;Port=5432;Username=postgres;Password=postgres`).

```bash
docker run -d --name pandacount-test-db -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16-alpine
dotnet test
```

Se cambi l'API, rigenera il contratto e committalo:

```bash
UPDATE_OPENAPI=1 dotnet test --filter OpenApiContractTests
```

## Frontend (`web/`)

Angular 22 (standalone component, signals, zoneless, rotte lazy, TypeScript strict), nessuna libreria
di componenti. Serve Node 22.12+ (in CI e nel Dockerfile Node 24).

```bash
cd web
npm ci
npm start            # http://localhost:4200, con proxy di /api e /healthz verso l'API su :8080
npm test             # test unitari (Vitest); npm run test:ci per un solo giro
npm run lint         # ESLint + controllo delle API vietate (innerHTML, bypassSecurityTrust, console...)
npm run build        # build di produzione in web/dist/pandacount/browser (con i budget di angular.json)
```

In sviluppo l'API va avviata a parte (`dotnet run --project src/PandaCount.Api`). Il link di un gruppo
si apre anche su `ng serve`: `http://localhost:4200/g#<token>`.

**Build servita dall'API.** Nell'immagine Docker lo stage `web` esegue `npm ci` e la build, e il
risultato sostituisce il segnaposto di `src/PandaCount.Api/wwwroot`. In locale non serve copiare
nulla: si indica all'API la cartella della build con `ASPNETCORE_WEBROOT`:

```bash
(cd web && npm run build)
ASPNETCORE_WEBROOT="$PWD/web/dist/pandacount/browser" dotnet run --project src/PandaCount.Api
```

Nel repository `wwwroot` contiene solo la pagina segnaposto, così `dotnet build` e i test del backend
funzionano anche senza Node; la build del frontend non si committa (`web/dist` è ignorata).

**Client dell'API generato.** `src/app/api/schema.d.ts` è generato da `docs/openapi.json` con
[openapi-typescript](https://openapi-ts.dev) e usato con `openapi-fetch` (wrapper tipizzato di `fetch`,
~6 kB): niente client scritto a mano. Dopo una modifica dell'API:

```bash
UPDATE_OPENAPI=1 dotnet test --filter OpenApiContractTests   # aggiorna docs/openapi.json
(cd web && npm run generate:api)                              # rigenera il client
```

La CI fallisce (`npm run check:api`) se il client non corrisponde al contratto.

**Importi.** L'API parla in centesimi interi; il frontend non fa mai aritmetica in virgola mobile sugli
importi (`src/app/core/money.ts`). La divisione nel form (`src/app/core/split.ts`) replica
`PandaCount.Shared/SplitCalculator.cs` e il suo ordine (nome con confronto ordinale, poi id): i vettori di
`docs/split-vectors.json` sono generati dai test C# (`UPDATE_VECTORS=1 dotnet test --filter SplitVectorsTests`)
e verificati dai test del frontend.

**CSP.** L'app funziona con la CSP del server senza `unsafe-inline`: nessuno stile nei componenti
(tutti gli stili sono file globali in `src/styles/`), critical CSS inline disattivato, nessun `<base>`
(`base-uri 'none'`: script e stili hanno URL assoluti con `deployUrl`), Trusted Types con le sole
policy `angular` e `angular#bundler`.

**Test end-to-end.** `web/e2e/` contiene una suite Playwright con dati sintetici (Anna, Bruno, Carla):
percorso principale (admin crea il gruppo → link → "Chi sei?" → import di spese e rimborsi → saldi →
nuovo movimento con resto → modifica → elimina/ripristina → export) e regressioni (più schede, import con
file cambiati, form senza membri o con errore, link incollato nella stessa scheda, link incollato a mano).
`passkeys.e2e.ts` prova le passkey con l'autenticatore virtuale di Chromium (CDP `WebAuthn.addVirtualAuthenticator`):
proteggere il nome, eventi «verificato», secondo dispositivo senza e con la passkey, azzeramento
dall'amministrazione. Serve l'API con `Passkeys__RpId=localhost` e `Passkeys__Origins=http://localhost:8080`
(WebAuthn non accetta un indirizzo IP come RP ID: questi test aprono le pagine su `localhost`); senza, sono
saltati, oppure falliscono con `E2E_REQUIRE_PASSKEYS=1` (come in CI).
Ogni test fallisce con errori di console, eccezioni non gestite o violazioni della CSP. Gira contro l'API in
ambiente Production che serve la build (in CI nel job `e2e`):

```bash
(cd web && npm run build)
ASPNETCORE_ENVIRONMENT=Production ASPNETCORE_URLS=http://127.0.0.1:8080 \
  ASPNETCORE_WEBROOT="$PWD/web/dist/pandacount/browser" Admin__Token=<almeno 32 caratteri> \
  Passkeys__RpId=localhost Passkeys__Origins=http://localhost:8080 \
  ConnectionStrings__PandaCount="Host=...;Database=pandacount_e2e;..." dotnet run --project src/PandaCount.Api
cd web && npx playwright install chromium   # una volta
E2E_ADMIN_TOKEN=<lo stesso token> npm run e2e
```

### Cambiare tema

Tutte le scelte visive (colori, raggi, spaziature, font, ombre) sono custom properties in
[`web/src/styles/theme.css`](web/src/styles/theme.css); i componenti usano solo quelle variabili. Ogni
colore è scritto come `light-dark(<chiaro>, <scuro>)`: il valore usato dipende da `color-scheme`, che
segue il sistema o la scelta "Aspetto" dell'app (attributo `data-theme` su `<html>`, ricordato in
`localStorage`). Per un tema diverso basta cambiare i valori in quel file e ricostruire.

### Migrazioni

```bash
dotnet tool restore
ASPNETCORE_ENVIRONMENT=Development dotnet ef migrations add NomeMigrazione -p src/PandaCount.Api -o Data/Migrations
```

La tabella dello storico delle migrazioni si chiama `ef_migrations` (schema `public`).

## Configurazione

Solo variabili d'ambiente (o `appsettings`).

| Variabile | Obbligatoria | Descrizione |
|---|---|---|
| `ConnectionStrings__PandaCount` | sì | Formato Npgsql: `Host=...;Database=pandacount;Username=pandacount;Password=...`. L'utente deve essere owner del database: l'app crea solo le tabelle. |
| `Admin__Token` | sì fuori da Development | Segreto per `/api/admin/*`, almeno 32 caratteri (es. `openssl rand -base64 48`). Senza, l'app non parte. |
| `Proxy__KnownNetworks` | consigliata dietro proxy | Reti dei reverse proxy da cui accettare `X-Forwarded-For`/`X-Forwarded-Proto`. Formato sotto. Senza, gli header inoltrati sono ignorati, il limite sui tentativi falliti vede solo l'IP del proxy e all'avvio compare un Warning (fuori da Development). |
| `TZ` | no | Fuso orario per date e ore nei CSV (es. `Europe/Rome`). |
| `Serilog__MinimumLevel__Default` | no | Livello di log (`Information` di default). Anche `Serilog__MinimumLevel__Override__<categoria>`. |
| `Serilog__Json` | no | `true`/`false`: forza il formato JSON. Default: JSON fuori da Development, testo leggibile in Development. |
| `Access__FailedAttemptsPerMinute` | no | Tentativi con token sbagliato per IP al minuto (default 10), poi `429`. |
| `Access__RequestsPerMinutePerToken` | no | Limite generale per token (default 600/min). |
| `Access__ImportExportPerMinute` | no | Import ed export per token (default 20/min). |
| `OpenApi__Enabled` | no | Espone `/openapi/v1.json` anche fuori da Development (default no). |
| `Passkeys__RpId` | no | Attiva le passkey. È il dominio pubblico dell'istanza, senza schema né porta (es. `count.example.org`). Senza, le passkey non sono disponibili e l'interfaccia non le propone. Vedi [Passkey](#passkey). |
| `Passkeys__Origins` | no | Origini da cui si accettano le passkey, separate da virgole (default `https://<RpId>`). Solo `https://`; `http://` vale solo per `localhost` (sviluppo e test). |
| `Passkeys__RpName` | no | Nome mostrato dal dispositivo quando chiede la passkey (default `PandaCount`). |
| `Passkeys__SessionDays` | no | Durata della sessione verificata in giorni, da 1 a 365 (default 30). |
| `Passkeys__RequestsPerMinute` | no | Richieste di registrazione/accesso con passkey al minuto, per token del gruppo e IP (default 30), poi `429`. |

### Passkey

Chi ha il link di un gruppo può scegliere qualunque nome. Con una passkey (impronta, volto o PIN del
dispositivo) un membro può **proteggere il proprio nome**: da quel momento il nome si usa solo dopo la verifica
con la passkey, e le sue modifiche compaiono nello storico come «verificato». È facoltativo e vale per il
singolo membro: gli altri continuano come prima, con gli stessi permessi.

```yaml
environment:
  Passkeys__RpId: "count.example.org"
  # Passkeys__Origins: "https://count.example.org"   # default: https://<RpId>
```

- Funziona solo su HTTPS (limite dei browser); `http://localhost` è accettato per sviluppo e test se indicato
  in `Passkeys__Origins`. Ogni origine deve avere come host il `RpId` o un suo sottodominio. Una
  configurazione non valida ferma l'avvio con un messaggio che la indica.
- **Il `RpId` non si cambia dopo**: le passkey sono legate a quel dominio e con un dominio diverso non
  funzionano più (resta solo l'azzeramento dall'amministrazione).
- La prima passkey di un nome la registra chiunque abbia il link («primo che arriva»). Se un nome è stato
  protetto dalla persona sbagliata, o il dispositivo è perso, il rimedio è in `/admin`: **Passkey → Azzera le
  passkey** del membro. Il nome torna libero e si può proteggere di nuovo. Non ci sono altri modi di recupero.
- Dopo la verifica il browser riceve un cookie di sessione (`HttpOnly`, `Secure`, `SameSite=Strict`) valido
  `Passkeys__SessionDays` giorni. Azzerare le passkey, rimuovere la passkey usata per entrare o generare un nuovo link del gruppo
  chiude le sessioni.
- Se si toglie `Passkeys__RpId` dopo che dei nomi sono stati protetti, quei nomi restano protetti ma nessuno
  può più verificarsi: vanno azzerati dall'amministrazione.
- Dietro un reverse proxy non serve altro: il controllo dell'origine usa quella dichiarata dal browser dentro
  la risposta firmata, non gli header inoltrati.

### `Proxy__KnownNetworks`

Una sola variabile d'ambiente di tipo stringa con una o più reti in notazione CIDR, separate da
virgole (sono accettati anche `;` e spazi). Un singolo host si scrive con `/32` (IPv4) o `/128` (IPv6).

```yaml
environment:
  Proxy__KnownNetworks: "192.168.1.1/32"                         # un solo proxy
  # Proxy__KnownNetworks: "172.18.0.0/16,192.168.1.1/32,fd00::/8" # più reti
```

- Va indicata la rete da cui il proxy si connette a PandaCount (es. la rete Docker condivisa con
  Traefik/Caddy), non quella dei client.
- Un CIDR non valido ferma l'avvio con un messaggio che lo indica.
- `X-Forwarded-For` di una richiesta che arriva da un indirizzo fuori da queste reti viene ignorato,
  quindi un client non può falsificare il proprio IP.
- Da un proxy dichiarato si usa solo l'ultimo indirizzo di `X-Forwarded-For` (un solo livello di proxy).
- Il limite sui tentativi con token sbagliato (`Access__FailedAttemptsPerMinute`) vale per indirizzo
  IPv4 e per prefisso `/64` IPv6. Un token valido passa sempre, anche da un IP bloccato.

### Log

Una riga JSON compatta per evento su stdout (formato Serilog "rendered compact"), con `@tr`
(TraceId) e `@sp` (SpanId) in ogni riga della richiesta. Un evento per richiesta HTTP con metodo,
rotta, stato, durata e membro (`X-PandaCount-Member`). `/healthz` non viene registrato. Token,
header `Authorization` e corpi delle richieste non finiscono mai nei log; un percorso del tipo
`/g/<token>` (anche `//g/...`, `/g%2F...`) viene scritto come `/g/***` in ogni proprietà, compreso
il `RequestPath` dello scope di hosting. Al primo avvio su un database vuoto l'errore di EF Core
sulla lettura di `ef_migrations` (che ancora non esiste) viene scartato: non è un problema.

### Container

- Immagine `ghcr.io/mcauzzi/pandacount` (tag `latest` e SHA da `main`, versione dai tag `v*`).
- Porta 8080, utente non root (UID 1654), base `aspnet` chiseled: niente shell, quindi niente
  healthcheck con `curl` dentro il container; usare `GET /healthz` dall'esterno.
- Funziona con root filesystem in sola lettura e `cap_drop: ALL`. Non scrive su disco; un `tmpfs`
  su `/tmp` è comunque consigliato come rete di sicurezza.

## Import da Tricount

Dall'interfaccia (pagina Import) oppure con l'API, nel gruppo del token usato:

```bash
TOKEN=...   # la parte dopo /g#
# anteprima: movimenti, membri nuovi, duplicati (spese e rimborsi insieme)
curl -s -H "Authorization: Bearer $TOKEN" \
  -F "file=@spese.json;type=application/json" -F "file=@rimborsi.json;type=application/json" \
  "http://localhost:8080/api/import/tricount?dryRun=true"
# import vero
curl -s -H "Authorization: Bearer $TOKEN" \
  -F "file=@spese.json;type=application/json" -F "file=@rimborsi.json;type=application/json" \
  "http://localhost:8080/api/import/tricount"
```

- Il file è l'array JSON esportato da Tricount (`date`, `type`, `description`, `category`,
  `paid_by`, `total`, `shares`). Gli importi sono letti come decimali esatti e convertiti in centesimi.
- Tricount esporta due file: spese e rimborsi. Vanno caricati **insieme** (più campi `file` nella
  stessa richiesta): un'unica anteprima, un'unica transazione, 5 MB in tutto. Le righe con
  `"type": "reimbursement"` (chi sta in `paid_by` ha dato i soldi ai membri in `shares`) diventano
  movimenti `transfer`. Senza il file dei rimborsi i saldi non tornano con quelli di Tricount.
- Le righe con `"deleted": true` (export di PandaCount con `includeDeleted=true`) vengono saltate e
  contate in `skippedDeleted`.
- Descrizione, categoria e nomi vengono normalizzati come nell'API (spazi esterni tolti); descrizione
  vuota, caratteri di controllo, importi oltre 1.000.000.000,00, più di 200 quote in una riga o più di
  500 membri nuovi rendono l'import non valido.
- Tutto o niente: se una riga è sbagliata (quote ≠ totale, data non valida, tipo sconosciuto...)
  non si importa nulla e la risposta (`422`) elenca le righe da correggere.
- Si può rilanciare: i movimenti identici già presenti vengono contati come duplicati e saltati.
- I membri mancanti vengono creati per nome. Emoji e caratteri non ASCII restano come sono.
- **Non committare i file esportati da Tricount**: contengono dati personali (il `.gitignore`
  esclude `tricount*.json` e `*_expenses.json`).
