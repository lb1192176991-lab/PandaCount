# PandaCount

Alternativa self-hosted a Tricount per dividere le spese di un gruppo di amici.
Backend ASP.NET Core (.NET 10) + PostgreSQL; il frontend (Angular, cartella `web/`) è servito dallo
stesso processo. Un solo container, porta 8080.

- Più gruppi, ognuno con il suo link `https://<host>/g#<token>`; i gruppi si creano dall'amministrazione.
- Movimenti (spese, trasferimenti, entrate) con divisione in parti uguali, importi esatti o quote.
- Saldi, rimborsi suggeriti, storico di tutte le modifiche, import da Tricount, export JSON/CSV.
- [Dati di pagamento](#dati-di-pagamento) facoltativi per membro (IBAN, PayPal.me, nota), mostrati sotto i
  rimborsi suggeriti con «Copia IBAN» e «Paga con PayPal».
- [Movimenti in valuta estera](#valute-e-modifiche-contemporanee) convertiti nella valuta del gruppo con il
  cambio indicato; le modifiche contemporanee allo stesso movimento non si sovrascrivono in silenzio.
- Facoltativo, per chi vuole: [nome protetto](#proteggere-il-proprio-nome) da una chiave salvata sul dispositivo.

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
con data e ora dell'ultimo aggiornamento. I saldi mostrati offline sono quelli calcolati dal server
all'ultimo aggiornamento.

**Movimenti nuovi senza rete.** Spese, rimborsi ed entrate si possono aggiungere anche offline, con tutte le
modalità di divisione e la valuta estera. Il movimento resta sul dispositivo, in cima a Movimenti nella
sezione «Da inviare» con l'etichetta «In attesa di invio», e in alto compare «N movimenti da inviare». Non
entra nei saldi finché non arriva al server (la nota della sezione dice di quanto cambierà il proprio saldo).
Finché non è partito si può aprire per correggerlo o scartarlo. I movimenti partono da soli, nell'ordine in
cui sono stati scritti, quando torna la rete, quando si riapre l'app e quando la si riporta in primo piano;
un avviso dice quanti ne sono arrivati. Ognuno ha una chiave generata dal dispositivo (header
`Idempotency-Key`, vedi [docs/api.md](docs/api.md)): se la risposta si perde e l'invio si ripete, il server
non crea un doppione. Ad app chiusa non parte nulla (la Background Sync non c'è su iOS e il service worker di
Angular non la gestisce): si invia alla prossima apertura.

Se il server rifiuta un movimento (es. una persona eliminata nel frattempo, gruppo archiviato, valuta del
gruppo cambiata, nome protetto senza la chiave su questo dispositivo) gli altri partono lo stesso; quello
rifiutato resta in «Da inviare» con il motivo e i pulsanti **Correggi**, **Riprova** (per la valuta:
**Invia così**) e **Scarta**. Nulla viene eliminato senza chiedere: con il link revocato i movimenti aspettano
un link nuovo e la pagina «Link non valido» li segnala e permette di scaricarli (JSON nel formato
dell'importazione); togliere il gruppo dal dispositivo avvisa prima che andranno persi.

Le altre modifiche offline (correggere o eliminare movimenti già sul server, membri, rimborsi, impostazioni)
non sono previste: i pulsanti sono disattivati e tornano attivi quando torna la rete.

**I dati restano sul dispositivo** (IndexedDB del browser, separati per gruppo) finché il gruppo non viene
rimosso con «Rimuovi questo gruppo dal dispositivo» nella pagina Gruppo, oppure finché il server non rifiuta
il link perché è stato rigenerato: in quel caso vengono eliminati alla prima connessione (non i movimenti da
inviare, che restano finché non arrivano, vengono scartati o si toglie il gruppo). Chi ha in mano il
dispositivo sbloccato li può leggere, anche se nel frattempo il link è stato revocato e il dispositivo non si
è più collegato. Il browser può svuotarli da solo se lo spazio scarseggia o, su iOS, dopo un lungo periodo
senza usare l'app.

Quando esce una versione nuova compare l'avviso «È disponibile una versione nuova» con il pulsante
**Ricarica**: l'app non si ricarica da sola, per non far perdere un form compilato a metà.

## Proteggere il proprio nome

Chi ha il link del gruppo sceglie da sé «Chi sei?» e può scegliere qualsiasi nome. Chi vuole può
**proteggere il proprio nome**: da quel momento il nome si usa solo dai dispositivi che ne hanno la chiave.
È facoltativo e vale nome per nome: chi non lo fa continua come prima. Non servono account, password o
passkey.

- **Proteggere**: in «Chi sei?» o in «Membri», dopo aver scelto il proprio nome, «Proteggi il mio nome su
  questo dispositivo» (si può dare un nome al dispositivo, per esempio «Telefono»). Il dispositivo genera
  una chiave casuale da 256 bit e la manda una volta al server, che ne salva solo l'hash. La chiave resta
  nel browser, accanto al link del gruppo. Accanto al nome compare un lucchetto, e nello storico le
  modifiche fatte con la chiave sono segnate come «verificato».
- **Primo che arriva**: la prima protezione di un nome la fa chiunque abbia il link. Se un nome è stato
  protetto dalla persona sbagliata, lo azzera l'amministrazione (vedi sotto).
- **Altro dispositivo**: «Usa il mio nome su un altro dispositivo» crea un **link personale**: il link del
  gruppo con in coda il membro e una chiave monouso (`/g#<token>.<id membro>.<chiave>`). Aprendolo (o
  incollandolo nella pagina di benvenuto dell'app installata, per esempio su iPhone) il dispositivo entra
  nel gruppo già con quel nome e registra una chiave tutta sua. Il link personale **vale una volta sola e
  scade dopo 7 giorni**; chi lo ha, finché vale, può usare il nome: va mandato solo a sé stessi. Ogni
  dispositivo compare nell'elenco «Nome protetto» e si può togliere da lì (al massimo 10 dispositivi per
  nome); tolto l'ultimo, il nome non è più protetto.
- **Cosa cambia per gli altri**: un nome protetto non si può scegliere in «Chi sei?» senza la chiave, e lo
  rinomina, archivia o elimina, e ne cambia i [dati di pagamento](#dati-di-pagamento), solo chi lo usa. Tutto il resto resta com'è: tutti possono aggiungere e
  modificare i movimenti, anche quelli che riguardano un membro protetto.
- **Dispositivo perso, dati del browser svuotati, nome protetto dalla persona sbagliata**: in
  `/admin` → «Nomi protetti» → «Azzera la protezione». Il nome torna libero; i dispositivi che lo usavano
  tornano a «Chi sei?» con un messaggio, alla prima richiesta.
- **Nuovo link del gruppo**: rigenerare il link **non** azzera le protezioni. Le chiavi dei dispositivi
  restano valide con il link nuovo (chi lo apre su un dispositivo già protetto ritrova il proprio nome); i
  link personali non ancora usati decadono, perché contenevano il link vecchio. Se il link è stato
  rigenerato proprio perché un estraneo aveva protetto un nome, quel nome va anche azzerato.
- **Gruppo archiviato**: chi ha la chiave continua a usare il proprio nome in sola lettura; non si possono
  proteggere altri nomi, né aggiungere o togliere dispositivi (lo può fare solo l'amministrazione, azzerando).
- **Offline**: la chiave resta sul dispositivo e i dati salvati si consultano come sempre. «Rimuovi questo
  gruppo dal dispositivo» elimina anche la chiave: per riprendere il nome servirà un link personale o
  l'azzeramento.

Cosa protegge e cosa no: [`SECURITY.md`](SECURITY.md).

## Dati di pagamento

Ogni membro può indicare dove ricevere i soldi dei rimborsi: in «Membri», il pulsante con il portafoglio accanto
al nome apre i campi **IBAN**, **PayPal.me** e **Nota** (es. «Satispay: 333 1234567»). Tutti facoltativi.

- **Controlli**: l'IBAN si scrive con o senza spazi, maiuscole o minuscole; deve superare il controllo modulo 97
  (un errore di battitura viene quasi sempre trovato) e si salva senza spazi. Per PayPal.me basta il nome del
  link (`mariorossi` per `paypal.me/mariorossi`), ma va bene anche il link intero. La nota è una riga, al
  massimo 200 caratteri.
- **Nei rimborsi suggeriti** («Saldi»), sotto ogni rimborso compaiono i dati di chi riceve: l'IBAN con
  «Copia IBAN» (copiato senza spazi), «Paga con PayPal» e la nota. Con l'euro come valuta del gruppo il link
  PayPal porta già l'importo (`https://paypal.me/<nome>/12.30EUR`); con un'altra valuta si apre senza importo.
  È un normale link a paypal.me: PandaCount non parla con PayPal e non sa se il pagamento è stato fatto
  (per quello resta «Segna come pagato»).
- **Offline** i dati di pagamento si vedono come il resto (sono salvati con i membri sul dispositivo); si
  modificano solo con la rete.
- **Chi li modifica**: chiunque abbia il link, come il nome. Se il nome è [protetto](#proteggere-il-proprio-nome),
  solo chi ne ha la chiave. Ogni modifica finisce nello storico e si può annullare.
- **Chi li vede**: chiunque abbia il link del gruppo, e restano nello storico delle modifiche, nell'export dello
  storico e nei backup anche dopo averli tolti. L'IBAN è un dato personale: va indicato solo in un gruppo di
  persone di cui ci si fida. Il form lo ricorda. Dettagli in [`SECURITY.md`](SECURITY.md#dati-di-pagamento-dei-membri),
  API in [`docs/api.md`](docs/api.md#dati-di-pagamento); test in `tests/PandaCount.Tests/MemberPaymentTests.cs` e
  `web/e2e/payments.e2e.ts`.

## Annullare le modifiche

Lo storico delle modifiche non si riscrive mai: annullare è una **modifica nuova** che riporta le cose a com'erano
prima, e resta anch'essa nello storico (azione `reverted`, con il riferimento all'evento annullato). Per questo
anche un annullamento si può annullare.

- **Dal dettaglio di un movimento**: ogni voce dello «Storico delle modifiche» ha «Torna a com'era prima». Il
  movimento torna alla versione precedente a *quella* modifica, anche se è stato cambiato ancora dopo; sulla voce
  dell'aggiunta il movimento viene eliminato (resta ripristinabile).
- **Dalla pagina Attività**: «Annulla» sugli eventi annullabili (movimenti, membri aggiunti, rinominati,
  archiviati o eliminati, importazioni). La pagina ha anche i filtri per azione, autore e periodo.
- **Importazioni**: annullare un'importazione elimina i suoi movimenti che nessuno ha toccato dopo (quelli
  modificati restano, e vengono elencati) e toglie o archivia i membri che aveva creato e che restano senza
  movimenti. Le importazioni fatte con una versione precedente non registrano che cosa hanno creato: non si
  annullano in blocco (i singoli movimenti sì).
- **Dall'amministrazione** (`/admin` → «Storico» nella scheda del gruppo): elenco di tutti gli eventi del
  gruppo, «Annulla» per evento (anche rinomina, valuta e archiviazione del gruppo, e senza i vincoli dei nomi
  protetti) e **«Riporta il gruppo a una data»**: movimenti e membri tornano com'erano in quel momento. Si può
  scrivere data e ora oppure usare «Riporta il gruppo a qui» su un evento (lo stato subito dopo quell'evento).
  Prima della conferma c'è sempre l'anteprima con quanti movimenti e membri cambierebbero e che cosa verrebbe
  saltato. Nome del gruppo, link e nomi protetti non vengono toccati.

Non si annullano: la creazione del gruppo, il link rigenerato, gli eventi dei nomi protetti. Un gruppo archiviato è
in sola lettura (annulla solo l'amministrazione); senza rete i pulsanti sono disattivati come le altre modifiche;
un membro con il nome protetto lo riporta a prima solo chi ne ha la chiave, o l'amministrazione.
Dettagli e casi limite in [`docs/api.md`](docs/api.md#annullamento-delle-modifiche); test in
`tests/PandaCount.Tests/RevertTests.cs` e `web/e2e/revert.e2e.ts`.

## Novità dall'ultima visita

Chiunque abbia il link può aggiungere o cambiare qualsiasi movimento: per accorgersene, l'app ricorda su ogni
dispositivo, gruppo per gruppo, l'ultimo evento dello storico già visto (`localStorage`, chiave `pandacount.seen`).

- **Che cosa conta**: gli eventi dello storico arrivati dopo, fatti da **altri** (l'autore è diverso dal nome scelto
  in «Chi sei?»; chi sta solo guardando vede quelli di tutti). Un'operazione conta una volta: un'importazione, o il
  suo annullamento, è una novità sola. Non conta un evento altrui che hai già annullato tu.
- **Dove si vede**: un numero sulla voce **Attività** (barra in basso e navigazione in alto; per i lettori di
  schermo «Attività, 3 novità»); in cima a **Movimenti** l'avviso «3 novità da Bruno e Elena» con quanti movimenti
  ti riguardano, **Vedi** (porta ad Attività) e **Segna come viste**; nell'elenco «nuovo» o «modificato» sui movimenti
  toccati, con «ti riguarda» (e un filo a sinistra) se paghi o hai una quota, prima o dopo la modifica.
- **Quando diventano viste**: aprendo **Attività** (o con «Segna come viste»). Per quella visita la pagina tiene
  l'etichetta «Nuovo» sugli eventi e il divisore «Già visti» prima di quelli vecchi; ricaricando non ci sono più.
- **Prima apertura di un gruppo** su un dispositivo: si parte dall'ultimo evento, niente valanga di novità.
- **Nessuna richiesta in più**: si usano le ultime 500 attività che l'app salva per l'uso offline a ogni
  sincronizzazione (dopo ogni caricamento e ogni modifica). Senza rete si vede quello che c'è sul dispositivo. Se
  dall'ultima visita gli eventi sono più di quelli salvati, il numero è per difetto («500+», «almeno 500 novità»).
- Il segno è del dispositivo, non della persona: su un altro telefono le novità si contano a parte. Si elimina con
  «Rimuovi questo gruppo dal dispositivo».

Logica in `web/src/app/core/audit/unseen.ts` (funzioni pure) e `web/src/app/core/audit/news.ts` (servizio); test in
`unseen.spec.ts`, `news.spec.ts`, `news-ui.spec.ts` e l'end-to-end `web/e2e/news.e2e.ts`.

## Struttura

```text
PandaCount.sln
src/PandaCount.Api      API, migrazioni EF Core, file statici del frontend (wwwroot)
src/PandaCount.Shared   contratti pubblici dell'API e calcolo puro delle divisioni (senza ASP.NET/EF)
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

**Testi dell'interfaccia (i18n).** Tutti i testi visibili sono marcati per
[`@angular/localize`](https://angular.dev/guide/i18n): `i18n` / `i18n-<attributo>` nei template, `$localize`
nel TypeScript. L'italiano è la lingua sorgente (`sourceLocale: it`): i testi stanno nel codice e oggi l'app
esiste solo in italiano. Il catalogo di tutti i testi è `web/src/locale/messages.json` (formato "simple JSON"
di `ng extract-i18n`, committato):

```bash
(cd web && npm run extract-i18n)   # rigenera src/locale/messages.json dopo aver cambiato o aggiunto testi
```

La CI fallisce (`npm run check:i18n`) se il catalogo non corrisponde ai testi marcati.

- **ID stabili**, scritti a mano: `<area>.<componente>.<chiave>` in lowerCamelCase, es.
  `i18n="@@balances.members.title"`, `$localize`:@@entries.form.saved:Movimento salvato.``. L'area è la
  cartella o la pagina (`app`, `shell`, `who`, `welcome`, `linkEntry`, `invalidLink`, `shared.<componente>`,
  `entries.<componente>`, `balances`, `stats`, `group`, `activity`, `admin.<sezione>`, `audit`, `domain`,
  `core.<cartella>`); `common.*` per i pochi testi condivisi (Annulla, Chiudi, conteggi come «3 movimenti»).
  Gli attributi hanno un suffisso (`.ariaLabel`, `.placeholder`, `.title`). Cambiare il testo non cambia l'ID;
  uno stesso ID deve avere sempre lo stesso testo.
- **Plurali**: nei template con ICU (`{n, plural, =1 {1 movimento} other {{{ n }} movimenti}}`); nel
  TypeScript con `plural(n, uno, altri)` di `core/domain/format.ts`, due messaggi con il numero dentro.
- **Attributi con interpolazione** (`aria-label="Rinomina {{ m.name }}"`): con Angular 22 `i18n-aria-label`
  su un attributo interpolato non lo applica (l'attributo sparisce). Si usa `[attr.aria-label]="renameLabel(m.name)"`
  con `$localize` nel componente. `i18n-<attributo>` va bene sugli attributi statici.
- **Niente `$localize` a livello di modulo** (regola ESLint): le traduzioni si caricano in `main.ts` prima
  dell'avvio e `$localize` traduce un testo quando lo valuta. Le etichette vanno in funzioni o getter.
- **Traduzione a runtime**, una sola build (niente `ng build --localize`). Per aggiungere una lingua, es.
  l'inglese: copiare `src/locale/messages.json` in `public/i18n/en.json`, mettere `"locale": "en"` e tradurre
  i valori lasciando i placeholder (`{$INTERPOLATION}`, `{$START_TAG_SPAN}`, ICU); aggiungere `'en'` a
  `TRANSLATED_LANGUAGES` in `src/app/core/i18n/language.ts`. All'avvio `pickLanguage(navigator.languages)`
  sceglie la lingua; se non è l'italiano `loadLanguage()` scarica `/i18n/en.json` e chiama
  `loadTranslations()` prima di `bootstrapApplication`. Con l'italiano non parte nessuna richiesta in più.
  Le chiavi mancanti restano in italiano. Da fare insieme alla prima lingua: aggiungere `/i18n/**` agli asset
  del service worker (`ngsw-config.json`, per l'uso offline), rendere dipendenti dalla lingua i formati di
  numeri, valute e date (oggi fissi `it-IT` in `core/domain/money.ts`, `core/domain/format.ts`,
  `stats/stats-calc.ts`), tradurre `<title>`/`description` di `index.html` e `manifest.webmanifest`, e
  decidere per i messaggi d'errore che arrivano dal server (problem details, oggi in italiano).

**Importi.** L'API parla in centesimi interi; il frontend non fa mai aritmetica in virgola mobile sugli
importi (`src/app/core/domain/money.ts`). La divisione nel form (`src/app/core/domain/split.ts`) replica
`PandaCount.Shared/SplitCalculator.cs` e il suo ordine (nome con confronto ordinale, poi id): i vettori di
`docs/split-vectors.json` sono generati dai test C# (`UPDATE_VECTORS=1 dotnet test --filter SplitVectorsTests`)
e verificati dai test del frontend. Lo stesso comando genera `docs/currency-vectors.json`, i vettori della
conversione di valuta (`SplitCalculator.ConvertTotal` e `Proportional`).

**Valuta estera nel client.** `src/app/core/domain/currency.ts` replica `ConvertTotal` e `Proportional` per
l'anteprima del form: il cambio è un intero scalato di 10^8 (`BigInt`), mai un numero in virgola mobile, e i
test (`currency.spec.ts`) passano tutti i vettori di `docs/currency-vectors.json`. Nell'API il cambio è un
numero JSON: ha al massimo 15 cifre significative, quindi il giro client → server → client non lo cambia.
I movimenti salvati offline prima di queste funzioni non hanno `version` né i campi della valuta: si
leggono come movimenti nella valuta del gruppo, senza migrazioni di IndexedDB.

**CSP.** L'app funziona con la CSP del server senza `unsafe-inline`: nessuno stile nei componenti
(tutti gli stili sono file globali in `src/styles/`), critical CSS inline disattivato, nessun `<base>`
(`base-uri 'none'`: script e stili hanno URL assoluti con `deployUrl`), Trusted Types con le sole
policy `angular`, `angular#bundler` e `pandacount#sw` (quest'ultima serve a registrare il service worker e
restituisce solo l'URL costante `/ngsw-worker.js`).

**PWA.** Il service worker è quello di Angular (`@angular/service-worker`, `ngsw-config.json`): c'è solo
nella build di produzione (non con `npm start`) e mette in cache i file dell'app, mai le risposte di `/api`
(le chiamate hanno l'header `ngsw-bypass` e non passano dal worker). L'API serve `index.html`,
`ngsw-worker.js`, `ngsw.json` e `safety-worker.js` con `Cache-Control: no-cache`. La registrazione è in
`src/app/core/pwa/sw-register.ts` e non usa quella di Angular, che passa una stringa a
`navigator.serviceWorker.register`: con `require-trusted-types-for 'script'` il browser la rifiuta. I dati
offline stanno in IndexedDB (`src/app/core/offline/offline-store.ts`, database `pandacount-offline`: `groups` con un
record per gruppo, `entries` con un record per movimento e chiave `[groupId, id]`) e li scrive
`src/app/core/offline/offline-sync.ts` dopo ogni caricamento e ogni modifica, in una sola transazione. Lo stato
offline (`src/app/core/http/connectivity.ts`) viene da `navigator.onLine` e dall'esito dell'ultima chiamata
all'API. Per togliere il service worker da un'installazione: servire `safety-worker.js` al posto di
`ngsw-worker.js`.

I movimenti da inviare stanno in un database a parte, `pandacount-outbox` (`src/app/core/offline/outbox-store.ts`:
`items`, un record per movimento con chiave l'UUID che fa da `Idempotency-Key` e indice `groupId`), perché quello
dei dati sincronizzati si svuota e si riscarica. L'invio è in `outbox.ts` (quando, una scheda alla volta con i
Web Locks, avvisi alle altre schede con un `BroadcastChannel`) e `outbox-send.ts` (ordine e gestione delle
risposte, senza Angular): prima di ogni invio il movimento è segnato come partito; rete assente, 401, 429
(rispettando `Retry-After`) e 5xx fermano la coda e si riprova con attesa crescente (da 5 secondi a 5 minuti);
gli altri 4xx segnano solo quel movimento. Il 422 `idempotency_key_reused` vuol dire che il movimento era
già arrivato e poi è stato corretto qui: se sul server non è cambiato (versione 1) la correzione parte con un
PUT, altrimenti viene segnalato il conflitto. Ogni invio dichiara il membro che ha scritto il movimento, con la
chiave del nome protetto se il dispositivo ce l'ha. `pending-entry.ts` calcola importi, quote ed effetto sul
saldo come il server, per mostrarli prima dell'invio.

**Test end-to-end.** `web/e2e/` contiene una suite Playwright con dati sintetici (Anna, Bruno, Carla):
percorso principale (admin crea il gruppo → link → "Chi sei?" → import di spese e rimborsi → saldi →
nuovo movimento con resto → modifica → elimina/ripristina → export) e regressioni (più schede, import con
file cambiati, form senza membri o con errore, link incollato nella stessa scheda, link incollato a mano) e
PWA (`offline.e2e.ts`: app aperta senza rete con movimenti e saldi dell'ultima sincronizzazione, modifiche
disattivate, ritorno online, gruppi separati e pulizia alla rimozione e al 401, avviso di versione nuova,
nessuna risposta di `/api` in Cache Storage, movimenti aggiunti offline corretti, scartati e inviati una volta
sola al ritorno della rete, movimento rifiutato che non blocca gli altri e si corregge) e nomi protetti (`member-keys.e2e.ts`: proteggere il nome,
secondo dispositivo rifiutato, link personale aperto e incollato, link già usato, reset dall'amministrazione,
gruppo archiviato, rimozione dal dispositivo, risposta persa mentre si registra la chiave, link personale
aperto su un dispositivo con una chiave che non vale più).
`currency-concurrency.e2e.ts` copre le quote «Importi» precompilate, un movimento in valuta estera (creazione,
dettaglio, elenco, modifica senza perdite), il conflitto di modifica con le due scelte e la valuta del
gruppo corretta dall'amministrazione. `payments.e2e.ts` copre i dati di pagamento: inseriti in «Membri» (con un
IBAN sbagliato rifiutato), mostrati nei rimborsi suggeriti con «Copia IBAN» e il link PayPal, poi offline.
Ogni test fallisce con errori di console, eccezioni non gestite o violazioni della CSP. Gira contro l'API in
ambiente Production che serve la build (in CI nel job `e2e`):

```bash
(cd web && npm run build)
ASPNETCORE_ENVIRONMENT=Production ASPNETCORE_URLS=http://127.0.0.1:8080 \
  ASPNETCORE_WEBROOT="$PWD/web/dist/pandacount/browser" Admin__Token=<almeno 32 caratteri> \
  ConnectionStrings__PandaCount="Host=...;Database=pandacount_e2e;..." dotnet run --no-launch-profile --project src/PandaCount.Api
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
rotta, stato, durata e membro (`X-PandaCount-Member`; `MemberVerified` se la richiesta aveva la chiave di un
nome protetto). `/healthz` non viene registrato. Token, header `Authorization`, chiavi dei nomi protetti
(header `X-PandaCount-Member-Key` e `X-PandaCount-New-Member-Key`) e corpi delle richieste non finiscono mai
nei log; un percorso del tipo
`/g/<token>` (anche `//g/...`, `/g%2F...`) viene scritto come `/g/***` in ogni proprietà, compreso
il `RequestPath` dello scope di hosting. Al primo avvio su un database vuoto l'errore di EF Core
sulla lettura di `ef_migrations` (che ancora non esiste) viene scartato: non è un problema.

### Container

- Immagine `ghcr.io/mcauzzi/pandacount` (tag `latest` e SHA da `main`, versione dai tag `v*`).
- Porta 8080, utente non root (UID 1654), base `aspnet` chiseled: niente shell, quindi niente
  healthcheck con `curl` dentro il container; usare `GET /healthz` dall'esterno.
- Funziona con root filesystem in sola lettura e `cap_drop: ALL`. Non scrive su disco; un `tmpfs`
  su `/tmp` è comunque consigliato come rete di sicurezza.

## Valute e modifiche contemporanee

**Valuta estera.** Saldi, quote e rimborsi sono sempre nella valuta del gruppo. Un movimento può però essere
inserito in un'altra valuta (API: `originalCurrency` + `exchangeRate`, vedi [`docs/api.md`](docs/api.md#valuta-estera)):

- il cambio lo indica chi inserisce il movimento (quante unità della valuta del gruppo vale 1 unità della
  valuta originale, al massimo 8 decimali); PandaCount non scarica cambi da Internet;
- il totale nella valuta del gruppo è `originale × cambio` arrotondato al centesimo (la metà si arrotonda
  lontano da zero), calcolato con decimali esatti, mai in virgola mobile;
- le quote si calcolano nella valuta originale e si convertono in proporzione: la loro somma è sempre
  esattamente il totale convertito (i centesimi di resto vanno ai resti più grandi; a parità, in ordine di nome);
- valuta, importi originali e cambio restano salvati con il movimento, nello storico e negli export;
- **limite noto**: tutte le valute sono trattate con 2 decimali, anche quelle che non ne hanno (es. JPY:
  1.500 yen si scrivono 1.500,00) o ne hanno 3.

L'amministrazione può correggere la valuta di un gruppo (`PUT /api/admin/groups/{id}` con `currency`): cambia
solo l'etichetta, **gli importi non vengono convertiti**. È rifiutata (`409`) se nel gruppo ci sono movimenti
inseriti in quella valuta come valuta estera.

**Modifiche contemporanee.** Ogni movimento ha una `version` che cresce a ogni modifica, eliminazione o
ripristino. Chi modifica o elimina può dire quale versione aveva letto (`expectedVersion`): se nel frattempo
il movimento è cambiato la risposta è `409` con `code` `entry_conflict` e nulla viene sovrascritto. Anche
senza `expectedVersion`, di due richieste arrivate nello stesso istante ne passa una sola.

### Nel form del movimento

- **Quote «Importi».** Passando alla modalità «Importi» i campi delle quote non partono vuoti: contengono già la
  divisione in parti uguali del totale tra le persone selezionate, con gli stessi centesimi (e lo stesso
  resto) di «In parti uguali». Finché non scrivi una quota a mano, le cifre seguono il totale e le persone
  selezionate; dalla prima quota scritta a mano non vengono più toccate. «Dividi in parti uguali» le
  ricalcola da capo. Un movimento salvato con importi esatti si riapre con i valori salvati.
- **Valuta.** Il campo «Valuta» parte dalla valuta del gruppo. Scrivendo un altro codice di tre lettere
  (l'elenco propone quelli già usati nel gruppo) compare il campo «Cambio», precompilato con l'ultimo cambio
  usato per quella valuta, e sotto l'importo l'anteprima del totale convertito («= 46,13 €»). Importo e quote
  si scrivono nella valuta originale. In modifica il form ripropone importi originali, valuta e cambio
  salvati: salvare senza cambiare nulla non altera gli importi.
- **Elenco e dettaglio** mostrano l'importo originale insieme a quello convertito («50,00 USD · 46,13 €»);
  lo storico elenca valuta originale, importo originale e cambio tra i campi modificati.
- **Conflitti.** Se qualcun altro modifica il movimento mentre hai il form aperto, al salvataggio compare un
  avviso con due scelte: «Ricarica (perdi le tue modifiche)» mette nel form il movimento com'è adesso;
  «Sovrascrivi comunque» salva la tua versione sopra la sua. Nel frattempo quello che hai scritto resta nel
  form. Dal dettaglio, «Elimina» non elimina un movimento cambiato dopo che l'hai aperto: lo mostra aggiornato.
- **Amministrazione.** In `/admin`, accanto a «Rinomina», «Valuta» corregge la valuta del gruppo, con l'avviso
  che gli importi non vengono convertiti.

## Statistiche

La pagina **Statistiche** (`/statistiche`, si apre dal pulsante «Statistiche» nella pagina Saldi) riassume le
spese del gruppo in un periodo a scelta: tutto, quest'anno, questo mese o un intervallo di date.

- **Riepilogo**: spese totali, numero di spese, media per spesa, spesa più grande (con il link al movimento),
  entrate a parte e, se ci sono, le spese in valuta estera con il totale nella valuta originale.
- **Per categoria** e **per membro** (quanto ha pagato e quanto è la sua parte): barre orizzontali.
- **Andamento per mese**: una colonna per mese, più la tabella con spese ed entrate.

Contano solo le spese non eliminate; i rimborsi (trasferimenti) non sono spese e non entrano nei totali. Gli
importi sono sempre nella valuta del gruppo. I numeri arrivano da `GET /api/stats`
([`docs/api.md`](docs/api.md#statistiche)), che li calcola in SQL.

Ogni numero è scritto anche come testo: la pagina si legge tutta senza i grafici (lettori di schermo compresi).
I grafici non usano librerie: sono elementi normali con le misure applicate via CSSOM (`[style.width.%]`), quindi
senza attributi `style` nel markup e dentro la CSP; i colori sono le variabili di `theme.css` (tema chiaro e
scuro), gli stili stanno in `web/src/styles/stats.css`.

**Senza rete** la pagina mostra le stesse statistiche calcolate sul dispositivo dai movimenti dell'ultima
sincronizzazione (`web/src/app/stats/stats-calc.ts`, stesse regole del server), con una nota che lo dice; se sul
dispositivo non c'è ancora nulla di salvato, avvisa che serve la rete.

Test: `tests/PandaCount.Tests/StatsTests.cs`, `web/src/app/stats/stats-calc.spec.ts`,
`web/src/app/stats/stats.spec.ts` e l'end-to-end `web/e2e/stats.e2e.ts`.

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
- Gli export di PandaCount hanno in più, per i movimenti in valuta estera, `original_currency`,
  `original_total`, `exchange_rate` e `original_shares`: reimportati, i movimenti li conservano. I file di
  Tricount non li hanno e si importano come prima.
- Descrizione, categoria e nomi vengono normalizzati come nell'API (spazi esterni tolti); descrizione
  vuota, caratteri di controllo, importi oltre 1.000.000.000,00, più di 200 quote in una riga o più di
  500 membri nuovi rendono l'import non valido.
- Tutto o niente: se una riga è sbagliata (quote ≠ totale, data non valida, tipo sconosciuto...)
  non si importa nulla e la risposta (`422`) elenca le righe da correggere.
- Si può rilanciare: i movimenti identici già presenti vengono contati come duplicati e saltati.
- I membri mancanti vengono creati per nome. Emoji e caratteri non ASCII restano come sono.
- **Non committare i file esportati da Tricount**: contengono dati personali (il `.gitignore`
  esclude `tricount*.json` e `*_expenses.json`).

## Backup e ripristino

Dalla pagina `/admin` (sezione «Backup e ripristino») oppure con l'API, con il token di amministrazione:

```bash
ADMIN=...   # Admin__Token
# backup completo di un gruppo in un file JSON
curl -s -H "Authorization: Bearer $ADMIN" -o backup.json \
  "http://localhost:8080/api/admin/groups/<id del gruppo>/backup"
# ripristino: crea un gruppo NUOVO e risponde con il suo link nuovo (si vede solo qui)
curl -s -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  --data-binary @backup.json "http://localhost:8080/api/admin/groups/restore"
# lo stesso gruppo esiste già in questa istanza? se ne fa una copia con id nuovi
curl -s -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  --data-binary @backup.json "http://localhost:8080/api/admin/groups/restore?newIds=true"
```

**Cosa contiene il file** (`"format": "pandacount-backup"`, `"formatVersion": 1`): il gruppo (id, nome, valuta,
data di creazione, archiviazione), i membri (anche archiviati, con i dati di pagamento; i backup fatti prima dei
dati di pagamento si ripristinano lo stesso), i movimenti (anche quelli eliminati, con quote,
versione, valuta originale, importi originali e cambio), tutto lo storico (con `revertsEventId` e `batchId`) e,
per i nomi protetti, l'hash SHA-256 delle chiavi dei dispositivi.

**Cosa non contiene**: il link del gruppo (né il token né il suo hash), le chiavi in chiaro dei nomi protetti
(esistono solo sui dispositivi) e i link personali non ancora usati. Contiene però tutti i dati del gruppo, nomi
compresi (anche gli IBAN): va custodito come un dump del database e non va committato.

**Come funziona il ripristino**

- Crea sempre un gruppo nuovo, con un **link nuovo** mostrato una volta sola come alla creazione: il link vecchio
  non torna a funzionare. Nulla viene mai sovrascritto o unito a un gruppo esistente.
- Se nell'istanza quel gruppo non c'è (istanza nuova, oppure gruppo eliminato) il ripristino mantiene tutti gli id:
  i saldi, i movimenti e lo storico sono identici, e i **nomi protetti continuano a funzionare** con le chiavi che i
  dispositivi hanno già (basta dare ai membri il link nuovo).
- Se il gruppo esiste già la risposta è `409`. Con «Ripristina come copia» (`newIds=true`) tutti gli id vengono
  rigenerati e i riferimenti rimappati (pagante, quote, storico e i suoi snapshot); il nome prende il suffisso
  «(copia)» e le chiavi dei nomi protetti si scartano: nella copia i nomi tornano liberi.
- Lo storico viene reinserito con le date e l'ordine originali (gli id degli eventi sono nuovi) e si chiude con
  un evento dell'amministrazione «gruppo ripristinato da un backup». Resta append-only: il ripristino fa solo `INSERT`.
- Tutto o niente, in una sola transazione. Il file viene controllato campo per campo con le stesse regole
  dell'API (testi, importi, somma delle quote, valuta estera, riferimenti tra membri, movimenti e storico): con un
  solo errore non si ripristina nulla e la risposta (`400`) elenca i problemi.
- Limiti: file di 25 MB al massimo, 5.000 membri, 100.000 movimenti, 500.000 eventi dello storico. Un gruppo più
  grande di così si salva e si ripristina con gli strumenti di Postgres (`pg_dump`).
- Un backup scritto con una versione del formato diversa (`formatVersion`) viene rifiutato con un messaggio chiaro.

Il backup di un gruppo non sostituisce il backup del database (`pg_dump`): serve a spostare un gruppo su un'altra
istanza, a tenerne una copia prima di un'operazione rischiosa o a recuperarlo dopo averlo eliminato per errore.
I test end-to-end della funzione sono in `web/e2e/backup.e2e.ts`. Dettagli dell'API in
[`docs/api.md`](docs/api.md#backup-e-ripristino-amministrazione-admin__token), cosa protegge e cosa no in [`SECURITY.md`](SECURITY.md).
