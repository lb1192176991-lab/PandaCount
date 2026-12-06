# PandaCount

Alternativa self-hosted a Tricount per dividere le spese di un gruppo di amici.
Backend ASP.NET Core (.NET 10) + PostgreSQL; il frontend (Angular, cartella `web/`) è servito dallo
stesso processo. Un solo container, porta 8080.

- Più gruppi, ognuno con il suo link `https://<host>/g#<token>`; i gruppi si creano dall'amministrazione.
- Movimenti (spese, trasferimenti, entrate) con divisione in parti uguali, importi esatti o quote.
- Saldi, rimborsi suggeriti, storico di tutte le modifiche, import da Tricount, export JSON/CSV.

Documentazione dell'API: [`docs/api.md`](docs/api.md) e [`docs/openapi.json`](docs/openapi.json).
Sicurezza: [`SECURITY.md`](SECURITY.md).

## Installazione e uso offline

PandaCount è una PWA: si usa dal browser e si può installare come app, senza passare da uno store.
Serve HTTPS (o `localhost`): senza, il browser non attiva il service worker.

- **Android (Chrome, Edge)**: apri il link del gruppo; nella pagina dei movimenti compare il riquadro
  «Installa PandaCount» con il pulsante **Installa**. In alternativa: menu ⋮ → «Installa app» (o «Aggiungi a
  schermata Home»).
- **iPhone e iPad**: apri il link in Safari, tocca **Condividi**, poi **Aggiungi alla schermata Home**.
  L'app installata non vede i dati di Safari: al primo avvio incolla il link del gruppo nella pagina di
  benvenuto («Incolla il link del gruppo»).
- **Desktop (Chrome, Edge)**: icona di installazione nella barra degli indirizzi, oppure il pulsante
  **Installa** nel riquadro. Firefox e Safari su Mac non installano il sito come app (Safari: File →
  «Aggiungi al Dock»), ma l'uso offline funziona lo stesso.

Il riquadro di invito si chiude con «Non ora» e non viene riproposto su quel dispositivo; non compare se
l'app è già installata.

**Senza rete** l'app si apre lo stesso e mostra i dati dell'ultimo aggiornamento: movimenti (tutti, con
ricerca e filtri), saldi, rimborsi suggeriti, membri e le ultime 500 attività. In alto compare «Sei offline»
con data e ora dell'ultimo aggiornamento. Offline l'app è in sola lettura: i pulsanti di modifica sono
disattivati e tornano attivi quando torna la rete (le modifiche offline non sono previste, per ora). I saldi
mostrati offline sono quelli calcolati dal server all'ultimo aggiornamento.

**I dati restano sul dispositivo** (IndexedDB del browser, separati per gruppo) finché il gruppo non viene
rimosso con «Rimuovi questo gruppo dal dispositivo» nella pagina Gruppo, oppure finché il server non rifiuta
il link perché è stato rigenerato: in quel caso vengono eliminati alla prima connessione. Chi ha in mano il
dispositivo sbloccato li può leggere, anche se nel frattempo il link è stato revocato e il dispositivo non si
è più collegato. Il browser può svuotarli da solo se lo spazio scarseggia o, su iOS, dopo un lungo periodo
senza usare l'app.

Quando esce una versione nuova compare l'avviso «È disponibile una versione nuova» con il pulsante
**Ricarica**: l'app non si ricarica da sola, per non far perdere un form compilato a metà.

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
policy `angular`, `angular#bundler` e `pandacount#sw` (quest'ultima serve a registrare il service worker e
restituisce solo l'URL costante `/ngsw-worker.js`).

**PWA.** Il service worker è quello di Angular (`@angular/service-worker`, `ngsw-config.json`): c'è solo
nella build di produzione (non con `npm start`) e mette in cache i file dell'app, mai le risposte di `/api`
(le chiamate hanno l'header `ngsw-bypass` e non passano dal worker). L'API serve `index.html`,
`ngsw-worker.js`, `ngsw.json` e `safety-worker.js` con `Cache-Control: no-cache`. La registrazione è in
`src/app/core/sw-register.ts` e non usa quella di Angular, che passa una stringa a
`navigator.serviceWorker.register`: con `require-trusted-types-for 'script'` il browser la rifiuta. I dati
offline stanno in IndexedDB (`src/app/core/offline-store.ts`, database `pandacount-offline`: `groups` con un
record per gruppo, `entries` con un record per movimento e chiave `[groupId, id]`) e li scrive
`src/app/core/offline-sync.ts` dopo ogni caricamento e ogni modifica, in una sola transazione. Lo stato
offline (`src/app/core/connectivity.ts`) viene da `navigator.onLine` e dall'esito dell'ultima chiamata
all'API. Per togliere il service worker da un'installazione: servire `safety-worker.js` al posto di
`ngsw-worker.js`.

**Test end-to-end.** `web/e2e/` contiene una suite Playwright con dati sintetici (Anna, Bruno, Carla):
percorso principale (admin crea il gruppo → link → "Chi sei?" → import di spese e rimborsi → saldi →
nuovo movimento con resto → modifica → elimina/ripristina → export) e regressioni (più schede, import con
file cambiati, form senza membri o con errore, link incollato nella stessa scheda, link incollato a mano) e
PWA (`offline.e2e.ts`: app aperta senza rete con movimenti e saldi dell'ultima sincronizzazione, modifiche
disattivate, ritorno online, gruppi separati e pulizia alla rimozione e al 401, avviso di versione nuova,
nessuna risposta di `/api` in Cache Storage).
Ogni test fallisce con errori di console, eccezioni non gestite o violazioni della CSP. Gira contro l'API in
ambiente Production che serve la build (in CI nel job `e2e`):

```bash
(cd web && npm run build)
ASPNETCORE_ENVIRONMENT=Production ASPNETCORE_URLS=http://127.0.0.1:8080 \
  ASPNETCORE_WEBROOT="$PWD/web/dist/pandacount/browser" Admin__Token=<almeno 32 caratteri> \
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
