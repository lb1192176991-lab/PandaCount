# API di PandaCount

Riferimento breve per chi sviluppa il frontend. Il contratto completo e aggiornato è
[`docs/openapi.json`](openapi.json) (OpenAPI 3.1): generare il client TypeScript da lì.
Un test fallisce se il file non corrisponde all'API (`UPDATE_OPENAPI=1 dotnet test` per rigenerarlo).
In sviluppo lo stesso documento è servito su `/openapi/v1.json`; in produzione no.

## Convenzioni

- JSON in camelCase. Enum come stringhe (`expense`, `transfer`, `income`, ...).
- **Importi in centesimi interi** (`long`): `1250` = 12,50 €. Solo import/export Tricount usano i decimali.
- Date dei movimenti `AAAA-MM-GG`; timestamp ISO 8601 in UTC.
- Errori come `application/problem+json` (`ProblemDetails`); per la validazione `errors` è un
  dizionario `campo → [messaggi]` con i nomi dei campi in camelCase. Messaggi in italiano.
- Tutte le risposte di `/api/*` hanno `Cache-Control: no-store`, anche `413` e `429`.
- I movimenti in valuta estera hanno anche gli importi originali, sempre in centesimi; l'unico decimale
  dell'API è il cambio (`exchangeRate`, numero JSON con al massimo 8 decimali, massimo `1000000`): sta senza
  perdite in un Number di JavaScript, ma i calcoli vanno fatti in aritmetica intera/decimale, mai in virgola mobile.
- Importo massimo di un movimento e di una quota: `100000000000` centesimi (1.000.000.000,00 €);
  pesi da 1 a 1.000.000; al massimo 200 quote per movimento. Oltre → `400`.
- Testi (nomi, descrizioni, categorie, filtri `q`, `category`, `actor`, `entityId`) con caratteri di
  controllo (es. NUL) → `400`.
- `page` oltre l'ultima pagina restituisce `items` vuoto (nessun errore anche con valori enormi).

## Accesso

| Header | Dove | Significato |
|---|---|---|
| `Authorization: Bearer <token del gruppo>` | tutto `/api/*` tranne `/api/admin/*` | Il token del link `https://<host>/g#<token>`. Il gruppo della richiesta si ricava da qui. |
| `X-PandaCount-Member: <id membro>` | facoltativo | Membro scelto in "Chi sei?": finisce come `actor` nello storico. Se manca, `actor` è `anonimo`. Se non è un membro del gruppo → 400. Se il membro ha il nome protetto serve anche la chiave (riga sotto). |
| `X-PandaCount-Member-Key: <chiave>` | con `X-PandaCount-Member` di un membro protetto | Chiave del dispositivo per quel nome (43 caratteri base64url). Mai in un URL. Vedi [Nomi protetti](#nomi-protetti). |
| `Idempotency-Key: <uuid>` | facoltativo, solo `POST /api/entries` | Chiave generata dal client per un movimento nuovo: ripetere la richiesta non crea un doppione. Vedi [Creazione idempotente](#creazione-idempotente). |
| `Authorization: Bearer <Admin__Token>` | `/api/admin/*` | Token di amministrazione dell'istanza. Mai in `localStorage`. |

- Il token sta nel **fragment** del link: il client lo legge da `location.hash`, lo salva in
  `localStorage`, lo toglie dall'URL con `history.replaceState` e lo manda in ogni chiamata.
- Gli export si scaricano con `fetch` e l'header `Authorization`, mai con il token in query string.
- `401` token mancante o sbagliato; `429` troppi tentativi sbagliati dallo stesso IP (o troppe
  richieste per token, o troppi import/export): rispettare `Retry-After`. Il limite sui tentativi
  sbagliati non blocca mai un token valido.
- Un gruppo archiviato è in sola lettura: tutte le richieste di modifica (POST/PUT/DELETE) rispondono `409`.
- `409` anche per una modifica concorrente che viola un vincolo (es. due "Aggiungi membro" con lo stesso nome).
- `409` con `code` `entry_conflict` quando un movimento è cambiato rispetto alla versione letta dal
  client: vedi [Concorrenza sui movimenti](#concorrenza-sui-movimenti).
- Un id che appartiene a un altro gruppo risponde sempre `404`.
- `403` con `code` nel `ProblemDetails` per i nomi protetti: `member_key_required` (manca la chiave),
  `member_key_invalid` (chiave sbagliata o non più valida: il client la elimina e torna a "Chi sei?"),
  `member_protected` (rinomina/archivia/elimina, o modifica dei dati di pagamento, di un membro protetto da parte
  di altri).
  Le chiavi sbagliate contano tra i tentativi falliti: oltre il limite la risposta è `429` con `Retry-After`
  e lo stesso `code` `member_key_invalid` (per il client vale come il `403`: la chiave va eliminata).

## Endpoint

### Sistema
| Metodo | Percorso | Note |
|---|---|---|
| GET | `/healthz` | Senza token. `200 ok` se il database risponde, altrimenti `503`. |

### Gruppo
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/me` | `MeDto` (gruppo e membro scelto) |

### Membri
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/members?includeArchived=true` | | `MemberDto[]` ordinati per nome |
| GET | `/api/members/{id}` | | `MemberDto` |
| POST | `/api/members` | `CreateMemberRequest` | `201 MemberDto` (409 se il nome esiste già) |
| PUT | `/api/members/{id}` | `UpdateMemberRequest` | `MemberDto` (rinomina/archivia/dati di pagamento); `403` `member_protected` se il membro è protetto e la richiesta non ha la sua chiave |
| DELETE | `/api/members/{id}` | | `204`; `409` se ha movimenti (va archiviato); `403` `member_protected` come sopra |

#### Dati di pagamento

`MemberDto.payment` (null se il membro non ne ha indicato nessuno) dice dove mandare i soldi di un rimborso:
`{ iban, paypalMe, note }`, tutti facoltativi. Li vede chiunque abbia il link del gruppo e li modifica chiunque
possa rinominare il membro (per un nome protetto: solo con la sua chiave). Con `PUT /api/members/{id}` e
`payment` presente i tre campi si **sostituiscono tutti**: un campo null o vuoto toglie quel dato; senza `payment`
restano com'erano. Regole (`400` con un errore per campo: `payment.iban`, `payment.paypalMe`, `payment.note`):

- `iban`: spazi tolti e lettere in maiuscolo, poi da 15 a 34 caratteri (paese, cifre di controllo, lettere e cifre)
  e controllo modulo 97 (ISO 13616). Si salva e si restituisce senza spazi.
- `paypalMe`: solo il nome del link `https://paypal.me/<nome>`, lettere e cifre, al massimo 20. Si accetta anche
  il link intero (`paypal.me/nome`, `https://www.paypal.me/nome/`) o `@nome`: resta solo il nome.
- `note`: testo libero su una riga (es. «Satispay: 333 1234567»), al massimo 200 caratteri, spazi esterni tolti.

Le modifiche finiscono nello storico come `updated` del membro (lo snapshot ha `payment`) e si annullano come le
altre. Il client compone il link di pagamento: `https://paypal.me/<nome>/<importo>EUR` se la valuta del gruppo è
EUR, altrimenti `https://paypal.me/<nome>` senza importo.

### Nomi protetti
Protezione facoltativa del nome con una chiave segreta salvata sul dispositivo. `MemberDto.isProtected`
dice se il membro ha almeno una chiave di dispositivo (da mostrare con un lucchetto).

| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/members/{id}/keys` | | `MemberKeyDto[]` (dispositivi e link personali non usati, senza valori). Solo con una chiave valida del membro (`403` altrimenti); `[]` se il nome non è protetto. |
| POST | `/api/members/{id}/keys` | `RegisterMemberKeyRequest` | `201 MemberKeyDto`; `200` se la stessa chiave era già registrata |
| DELETE | `/api/members/{id}/keys/{keyId}` | | `204`. Solo con una chiave valida del membro. Tolto l'ultimo dispositivo, il nome non è più protetto. |

Regole di `POST /api/members/{id}/keys`:

- La chiave nuova la genera il client (32 byte casuali, base64url senza padding: 43 caratteri) e va
  nell'header **`X-PandaCount-New-Member-Key`**, non nel corpo. Il server ne salva solo l'hash SHA-256.
- La richiesta si può ripetere: se la stessa chiave è già registrata per quel membro la risposta è `200`,
  anche quando il link personale usato la prima volta è ormai consumato. Il client salva la chiave prima di
  mandarla e, se la risposta si perde, riprova con la stessa.
- **Nome non protetto**: basta il token del gruppo ("primo che arriva"). `409` se il membro è archiviato.
- **Nome già protetto**: serve una chiave valida del membro (`X-PandaCount-Member` + `X-PandaCount-Member-Key`),
  oppure la chiave di un **link personale** in `X-PandaCount-Member-Key` **senza** `X-PandaCount-Member`:
  vale una volta sola e viene sostituita dalla chiave nuova (`403` `member_key_invalid` se già usata o
  scaduta; conta tra i tentativi falliti).
- `kind: "link"` (solo con una chiave valida del membro) registra la chiave di un link personale: scade
  dopo 7 giorni e non fa usare il nome, serve solo alla regola precedente. Il link personale è
  `https://<host>/g#<token>.<id membro>.<chiave del link>`.
- Limiti: 10 dispositivi e 5 link personali non usati per membro (`409` oltre).
- In un gruppo archiviato le chiavi esistenti valgono in lettura; registrare o togliere chiavi risponde `409`.

### Movimenti
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/entries` | | `PagedResult<EntryDto>`; filtri `q`, `memberId`, `from`, `to`, `category`, `type`, `includeDeleted`, `page`, `pageSize` (max 500) |
| GET | `/api/entries/monthly-totals` | | `MonthlyTotalDto[]` (`{ month: "yyyy-MM", expensesCents, expenseCount }`, mesi più recenti per primi): totale delle spese non cancellate per mese, stessi filtri dell'elenco (senza paginazione) |
| GET | `/api/entries/categories` | | `string[]` |
| GET | `/api/entries/currencies` | | `EntryCurrencyDto[]`: valute originali già usate nel gruppo (anche da movimenti eliminati), ognuna con il cambio del movimento modificato più di recente; la più recente per prima |
| GET | `/api/entries/{id}` | | `EntryDto` |
| POST | `/api/entries` | `EntryRequest` (+ header facoltativo `Idempotency-Key`) | `201 EntryDto`; con una chiave già usata: `201` con il movimento già creato, oppure `422` `idempotency_key_reused` se i dati sono diversi |
| PUT | `/api/entries/{id}` | `EntryRequest` | `EntryDto` (`409` se cancellato; `409` `entry_conflict` se `expectedVersion` non è la versione attuale) |
| DELETE | `/api/entries/{id}?expectedVersion=n` | | `204` (cancellazione logica). `expectedVersion` è facoltativo: se non è la versione attuale → `409` `entry_conflict` |
| POST | `/api/entries/{id}/restore` | | `EntryDto` (`409` se non cancellato) |
| GET | `/api/entries/{id}/history` | | `AuditEventDto[]` dal più vecchio |

#### Concorrenza sui movimenti

- `EntryDto.version` parte da `1` e cresce di 1 a ogni modifica, eliminazione o ripristino riusciti
  (eliminare un movimento già eliminato non cambia nulla). Gli snapshot dello storico la riportano.
- `EntryRequest.expectedVersion` (in `PUT`) e `?expectedVersion=` (in `DELETE`) sono facoltativi. Se
  presenti e diversi dalla versione attuale la risposta è `409` e non cambia nulla:

  ```json
  { "status": 409, "title": "Il movimento è stato modificato da qualcun altro nel frattempo. Ricaricalo e riprova.",
    "code": "entry_conflict", "currentVersion": 3 }
  ```

  Il controllo viene prima delle altre regole del movimento: vale anche per un movimento già eliminato.
  In creazione (`POST`) `expectedVersion` è ignorato.
- Senza `expectedVersion` vince l'ultima modifica, come prima. Fa eccezione la gara vera: di due richieste
  che leggono la stessa versione nello stesso istante ne passa una, l'altra riceve `409` `entry_conflict`
  (in database `version` è un token di concorrenza). In questo caso **`currentVersion` manca**: il client
  rilegge il movimento.
- Per sovrascrivere comunque: ripetere la richiesta senza `expectedVersion`, o con `currentVersion`.

#### Creazione idempotente

Un movimento inserito senza rete parte quando la rete torna, e la risposta si può perdere (rete che cade a metà,
app chiusa): il client rimanda la stessa richiesta e non deve nascere un doppione. Per questo `POST /api/entries`
accetta l'header facoltativo `Idempotency-Key` con un **UUID generato dal client**, uno per movimento nuovo, da
riusare identico a ogni nuovo tentativo.

- Il server salva la chiave con il movimento (colonna `idempotency_key`, unica nel gruppo) insieme all'hash SHA-256
  della richiesta. Due richieste contemporanee con la stessa chiave creano un solo movimento.
- **Stessa chiave, stessi dati**: `201` con lo stesso `Location` e il movimento **com'è adesso** (con le modifiche,
  o con `deletedAt`, se nel frattempo qualcuno l'ha modificato o eliminato), l'header `Idempotent-Replayed: true` e
  nessun evento nuovo nello storico. La chiave si controlla prima delle regole del movimento: la ripetizione vale
  anche se nel frattempo un membro della richiesta è stato eliminato o la valuta del gruppo è cambiata.
- **Stessa chiave, dati diversi** (es. il movimento è stato corretto sul dispositivo dopo un invio di cui non si è
  vista la risposta): `422` e nulla cambia. Il `ProblemDetails` dice quale movimento è nato con quella chiave:

  ```json
  { "status": 422, "title": "Questa chiave di idempotenza è già stata usata per un movimento con dati diversi.",
    "code": "idempotency_key_reused", "entryId": "0193…", "currentVersion": 1 }
  ```

  Il client può applicare la correzione con `PUT /api/entries/{entryId}` ed `expectedVersion: currentVersion`.
- «Stessi dati» vuol dire stesso corpo JSON: conta tutto tranne `expectedVersion` (ignorato in creazione) e gli
  zeri finali del cambio (`0.92` = `0.920`).
- Una richiesta rifiutata (`400`, `403`, `409`, `429`...) non consuma la chiave: corretta, si rimanda con la stessa.
- La chiave vale solo nel gruppo del token: un'altra istanza o un altro gruppo non ne sanno nulla. Senza l'header
  ogni `POST` crea un movimento, come prima. Una chiave che non è un UUID → `400`.
- Import, ripristino da backup e `PUT` non usano chiavi. Le chiavi **non entrano nel backup**: servono solo ai
  dispositivi che stanno ancora inviando con il link del gruppo, e il ripristino crea sempre un link nuovo.

#### Valuta estera

Saldi, quote, rimborsi e totali mensili sono **sempre nella valuta del gruppo** (`GroupDto.currency`).
Un movimento può essere inserito in un'altra valuta con due campi facoltativi di `EntryRequest`, da mandare insieme:

- `originalCurrency`: codice ISO 4217 di tre lettere, diverso dalla valuta del gruppo (il server toglie gli
  spazi e lo mette in maiuscolo; non controlla che il codice esista);
- `exchangeRate`: unità della valuta del gruppo per **1 unità della valuta originale** (`> 0`, al massimo
  `1000000`, al massimo 8 decimali). Esempio: gruppo in EUR, spesa in USD, `0.9225` = 1 USD vale 0,9225 €.

Con questi campi `totalCents` e, in modalità `exact`, gli `amountCents` delle quote sono nella valuta
**originale** (la somma delle quote deve dare il totale originale). Il server:

1. calcola le quote nella valuta originale con la modalità scelta (`exact`, `equal`, `weights`), come per
   un movimento normale;
2. calcola il totale nella valuta del gruppo: `round(totalCents × exchangeRate)`, metà lontano da zero,
   in aritmetica decimale (`50,00 USD × 0,9225 = 46,125 → 46,13`); oltre l'importo massimo → `400`;
3. converte le quote ripartendo il totale convertito in proporzione alle quote originali con il metodo dei
   resti più grandi: quota `i` = `floor(totale × originale_i / totale_originale)`, i centesimi avanzati ai
   resti più grandi (a parità, il primo nell'ordine dei partecipanti: nome ordinale, poi id). La somma è
   sempre esattamente il totale convertito. È `SplitCalculator.ConvertTotal` + `Proportional`;
   `docs/currency-vectors.json` (generato dai test C#, `UPDATE_VECTORS=1`) contiene casi da replicare nel client.

La risposta (`EntryDto`) ha `totalCents` e `shares[].amountCents` nella valuta del gruppo, più
`originalCurrency`, `originalTotalCents`, `exchangeRate` e `shares[].originalAmountCents` (tutti `null` per i
movimenti nella valuta del gruppo). Una quota con importo originale positivo resta anche se convertita vale `0`.

**Riaprire un movimento in modifica senza perdite**: rimandare `totalCents = originalTotalCents`,
`originalCurrency`, `exchangeRate` e le quote in modalità `exact` con `amountCents = originalAmountCents`
(oppure `equal`/`weights` se gli importi originali corrispondono): il server ricalcola gli stessi identici
importi. Rimandare il movimento senza `originalCurrency`/`exchangeRate` lo trasforma in un movimento nella
valuta del gruppo (con `totalCents` letto come valuta del gruppo).

Limite noto: tutte le valute sono trattate con 2 decimali (i "centesimi" di JPY o KWD sono solo una convenzione).

### Saldi
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/balances` | `BalancesResponse` (somma dei saldi sempre 0) |
| GET | `/api/settlements` | `SettlementDto[]`. "Segna come pagato" = `POST /api/entries` con `type: transfer`, `paidById: fromMemberId`, `splitMode: exact`, una quota a `toMemberId` di `amountCents`. |

### Statistiche
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/stats` | `StatsDto`; periodo con `from` e `to` (`AAAA-MM-GG`, estremi compresi, entrambi facoltativi: gli stessi dell'elenco dei movimenti) |

Regole di `GET /api/stats`:

- contano solo i movimenti **non eliminati** del periodo; tutti gli importi sono in centesimi nella **valuta del
  gruppo** (per i movimenti in valuta estera: il totale convertito);
- **spese** = movimenti `expense`: `expensesCents`, `expenseCount`, `averageExpenseCents` (media per spesa,
  arrotondata al centesimo con la metà lontano da zero; 0 senza spese) e `largestExpense` (`null` senza spese; a
  parità di importo la più recente);
- **entrate** (`income`) a parte: `incomeCents`, `incomeCount`; i **trasferimenti** (`transfer`) non entrano in
  nessun importo: c'è solo `transferCount`. `entryCount` = spese + entrate + trasferimenti;
- `categories`: spese per categoria, dalla più grande (`category: null` = senza categoria);
- `months`: un elemento per ogni mese (`"AAAA-MM"`) con spese o entrate, in ordine di tempo, con
  `expensesCents`, `expenseCount`, `incomeCents`, `incomeCount`; i mesi senza movimenti non compaiono;
- `members`: chi compare nelle spese del periodo, in ordine di nome: `paidCents` (quanto ha pagato) e
  `shareCents` (la sua parte, somma delle sue quote). La somma di ognuna delle due colonne è `expensesCents`;
- `originalCurrencies`: per ogni valuta estera usata nelle spese, `originalTotalCents` (somma nella valuta
  originale), `expensesCents` (la stessa somma convertita) ed `expenseCount`;
- un intervallo con `from` dopo `to` non è un errore: nessun movimento, tutto a zero. Una data non valida è `400`.

Le somme sono aggregazioni in SQL (`GROUP BY`): il server non carica i movimenti in memoria.

```json
{
  "currency": "EUR", "from": "2026-01-01", "to": "2026-12-31",
  "expensesCents": 9114, "expenseCount": 4, "incomeCents": 2000, "incomeCount": 1,
  "transferCount": 1, "entryCount": 6, "averageExpenseCents": 2279,
  "largestExpense": { "id": "…", "date": "2026-12-04", "description": "Taxi", "category": "Viaggi", "paidByName": "Anna", "totalCents": 4613 },
  "categories": [{ "category": "Viaggi", "expensesCents": 4613, "expenseCount": 1 }, { "category": null, "expensesCents": 500, "expenseCount": 1 }],
  "months": [{ "month": "2026-12", "expensesCents": 4613, "expenseCount": 1, "incomeCents": 2000, "incomeCount": 1 }],
  "members": [{ "memberId": "…", "memberName": "Anna", "isArchived": false, "paidCents": 8113, "shareCents": 4308 }],
  "originalCurrencies": [{ "currency": "USD", "originalTotalCents": 5000, "expensesCents": 4613, "expenseCount": 1 }]
}
```

### Storico
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/audit` | `PagedResult<AuditEventDto>` dal più recente; filtri `entityType`, `entityId`, `actor`, `actorMemberId`, `action`, `from`, `to`, `page`, `pageSize` |

### Annullamento delle modifiche

Lo storico è append-only: annullare non cancella nulla, è una **modifica nuova** che riapplica lo snapshot
`before` di un evento. Viene registrata con azione `reverted` e `revertsEventId` che indica l'evento annullato;
anche un evento `reverted` si può annullare.

| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| POST | `/api/audit/{eventId}/revert` | | `RevertResultDto`. Token del gruppo. `404` se l'evento non è di questo gruppo. |
| GET | `/api/admin/groups/{id}/audit` | | `PagedResult<AuditEventDto>` dal più recente, stessi filtri di `GET /api/audit`. `Admin__Token`. |
| POST | `/api/admin/groups/{id}/audit/{eventId}/revert` | | `RevertResultDto`, attore `admin`. `Admin__Token`. |
| POST | `/api/admin/groups/{id}/revert-to` | `RevertToRequest` | `RevertResultDto`. `Admin__Token`. `400` se `timestamp` manca o è nel futuro. |

**Che cosa fa `POST /api/audit/{eventId}/revert`**, secondo l'entità dell'evento. L'entità torna a com'era
*prima di quell'evento*, anche se dopo ci sono state altre modifiche:

| Evento | Effetto |
|---|---|
| movimento `created` / `imported` | eliminazione logica (ripristinabile) |
| movimento `updated`, `deleted`, `restored`, `reverted` | riapplica `before`: contenuto, quote (anche valuta originale, cambio e `originalAmountCents`) e stato eliminato/attivo. `version` cresce di 1. `409` se lo snapshot cita membri che non esistono più, o una valuta originale uguale alla valuta attuale del gruppo |
| membro `updated` | nome, archiviazione e dati di pagamento di prima (gli snapshot scritti prima dei dati di pagamento non li hanno: restano come sono); `409` se il nome è ora di un altro membro |
| membro `created` | elimina il membro; `409` se ha movimenti (anche eliminati) |
| membro `deleted` | ricrea il membro con lo stesso `id` e la stessa `createdAt`; `409` se il nome è occupato |
| membro `reverted` | come sopra, secondo la forma dell'evento (`before` assente → elimina; `after` assente → ricrea; altrimenti riapplica `before`) |
| import `imported` (riepilogo, entità `import`) | elimina logicamente i movimenti dello stesso `batchId` **non toccati dopo l'import** (quelli modificati, eliminati o ripristinati dopo si saltano e finiscono in `skipped`); dei membri creati dall'import, quelli senza movimenti attivi vengono eliminati se nessun movimento li cita più, altrimenti archiviati. Scrive un evento `reverted` per ogni elemento più un riepilogo (entità `import`), tutti con un `batchId` nuovo |
| import senza `batchId` (fatti prima di questa funzione) | `409`: non annullabile |
| gruppo, link (`tokenRotated`), chiavi (`memberKey*`), riepiloghi di annullamento | `409`: non annullabile |

- `409` anche quando non c'è nulla da annullare (l'entità è già com'era prima di quell'evento): non si scrivono eventi vuoti.
- **Nomi protetti**: valgono le regole delle modifiche ai membri. Annullare un evento di un membro protetto senza
  la sua chiave risponde `403` con `code` `member_protected`; annullando un import, i membri protetti si saltano
  (in `skipped`). I movimenti non hanno vincoli, come sempre.
- **Gruppo archiviato**: sola lettura, `409` come per le altre scritture.
- Una richiesta arrivata insieme a un'altra modifica dello stesso movimento può rispondere `409` con `code`
  `entry_conflict` (vedi [Concorrenza sui movimenti](#concorrenza-sui-movimenti)).

**Amministrazione.** `POST /api/admin/groups/{id}/audit/{eventId}/revert` fa lo stesso con attore `admin`, senza i
vincoli dei nomi protetti e anche in un gruppo archiviato. In più annulla gli eventi `updated` (e i loro
`reverted`) del gruppo: nome, valuta e archiviazione tornano quelli di `before` (`409` se la valuta di prima è
usata come valuta estera da qualche movimento). Creazione del gruppo, link e chiavi restano non annullabili.

**Riporta il gruppo a una data.** `POST /api/admin/groups/{id}/revert-to` con
`{ "timestamp": "2026-12-06T10:30:00Z", "dryRun": true }` riporta **movimenti e membri** allo stato che avevano in
quell'istante. Per ogni movimento o membro con eventi successivi (`createdAt > timestamp`) vale lo snapshot
`before` del primo evento successivo; se non c'è (creato dopo) viene eliminato: i movimenti logicamente, i membri
davvero se nessun movimento li cita più, altrimenti archiviati. Tutto in una transazione; ogni elemento cambiato
ha il suo evento `reverted` (con `revertsEventId` = primo evento successivo) più un evento riassuntivo sul gruppo
(`after.revertTo`), tutti con lo stesso `batchId`.

- `dryRun: true` esegue tutto e poi annulla la transazione: la risposta è esattamente quello che succederebbe
  (`eventIds` vuoto), e nulla cambia.
- In `skipped` finisce quello che non si è potuto riportare, con il motivo: un membro il cui nome di allora è ora
  usato da un altro membro che resta; un movimento il cui snapshot cita membri non più presenti.
- Nome, valuta e archiviazione del gruppo, link e nomi protetti **non** cambiano. Gli eventi delle chiavi non
  contano come modifiche del membro.
- Per tornare indietro: `revert-to` con l'istante dell'ultimo evento prima dell'operazione.
- Se dall'istante non è cambiato nulla, la risposta ha tutti i contatori a zero e non si scrivono eventi.

```
RevertToRequest  { timestamp, dryRun? }
RevertResultDto  { dryRun, entriesRestored, entriesDeleted, membersRestored, membersDeleted, membersArchived,
                   groupRestored, skipped: RevertSkippedDto[], eventIds: number[] }
                 // entriesRestored: movimenti riportati a una versione precedente (anche tornati attivi)
                 // entriesDeleted: eliminazioni logiche; eventIds: eventi "reverted" scritti
RevertSkippedDto { entityType, entityId, label, reason }   // reason è un testo per l'utente
```

**Import e `batchId`.** `POST /api/import/tricount` scrive lo stesso `batchId` su tutti gli eventi che genera
(membri creati, movimenti importati, riepilogo): è quello che permette di annullare l'import per intero.

### Import ed export (limite dedicato di richieste al minuto)
| Metodo | Percorso | Note |
|---|---|---|
| POST | `/api/import/tricount?dryRun=false` | Corpo JSON (array Tricount) oppure `multipart/form-data` con **uno o più** file nel campo `file` (es. spese + rimborsi). Max 5 MB in tutto, 10.000 righe in tutto. `200 ImportResultDto`; con righe sbagliate `422 ImportResultDto` con `errors` (con `file`) e niente importato. |
| GET | `/api/export/entries.json` | Array nel formato Tricount (reimportabile). Filtri come l'elenco movimenti. I `transfer` escono come `"type": "reimbursement"`; con `includeDeleted=true` i cancellati hanno `"deleted": true`. I movimenti in valuta estera hanno in più `original_currency`, `original_total`, `exchange_rate`, `original_shares`. |
| GET | `/api/export/entries.csv` | `;`, BOM UTF-8, importi `1234,50`, una colonna per membro. Dopo `Totale` le colonne `Valuta originale`, `Totale originale`, `Cambio` (vuote per i movimenti nella valuta del gruppo; totale e quote sono sempre nella valuta del gruppo). Nell'OpenAPI: `string`/`binary`. |
| GET | `/api/export/audit.json` | `AuditEventDto[]`, filtri come `/api/audit`. |
| GET | `/api/export/audit.csv` | Storico in CSV; dopo `Dopo` le colonne `Evento annullato` (`revertsEventId`) e `Operazione` (`batchId`); l'ultima colonna, `Verificato`, è `sì`/`no` (`actorVerified`). |

Nel CSV le celle che iniziano con `=`, `+`, `-`, `@`, tab o a capo sono precedute da `'`.

### Amministrazione (`Admin__Token`)
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/admin/groups` | | `AdminGroupDto[]` |
| POST | `/api/admin/groups` | `CreateGroupRequest` | `201 CreatedGroupDto` — **il link si vede solo qui** |
| PUT | `/api/admin/groups/{id}` | `UpdateGroupRequest` | `AdminGroupDto` (rinomina, archivia, corregge la valuta). `currency` cambia solo l'etichetta: **gli importi non vengono convertiti**. `409` se nel gruppo esistono movimenti (anche eliminati) con quella valuta come `originalCurrency`; `400` se non sono tre lettere. Nello storico è un evento `updated` del gruppo come la rinomina. |
| POST | `/api/admin/groups/{id}/rotate-token` | | `GroupLinkDto` — il link vecchio smette di funzionare. Le chiavi dei dispositivi restano valide con il link nuovo; i link personali non usati decadono. |
| GET | `/api/admin/groups/{id}/members` | | `AdminMemberDto[]` con il numero di dispositivi per membro |
| DELETE | `/api/admin/groups/{id}/members/{memberId}/keys` | | `204`: azzera le chiavi del membro (il nome torna non protetto) |
| DELETE | `/api/admin/groups/{id}` | `DeleteGroupRequest` | `204`; `400` se `confirmName` non è il nome esatto |

Senza `Admin__Token` configurato (solo in sviluppo) `/api/admin/*` risponde `503`.

### Backup e ripristino (amministrazione, `Admin__Token`)
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/admin/groups/{id}/backup` | | `GroupBackupDto` come file JSON (`Content-Disposition: attachment`, nome `pandacount-backup-<8 cifre dell'id>-<data>.json`). `404` se il gruppo non esiste. |
| POST | `/api/admin/groups/restore?newIds=false` | il file di backup come `application/json`, oppure `multipart/form-data` con **un solo** file nel campo `file` | `201 RestoreGroupResultDto` (con `Location`) — **il link nuovo si vede solo qui** |

Il backup contiene il gruppo, i membri (con i dati di pagamento), i movimenti (anche eliminati), tutto lo storico e
l'hash delle chiavi di dispositivo dei nomi protetti. Non contiene il token del gruppo, il suo hash, le chiavi dei
link personali né le chiavi di idempotenza dei movimenti (vedi [Creazione idempotente](#creazione-idempotente)): i
movimenti ripristinati non ne hanno, e i backup scritti prima che esistessero si ripristinano come sempre.

Il ripristino crea sempre un gruppo **nuovo** con un token nuovo, in una sola transazione (tutto o niente):

- `newIds=false` (default): mantiene tutti gli id del file. `409` con `code` `backup_group_exists` se esiste già
  un gruppo con quell'id; `409` con `code` `backup_ids_in_use` se esistono già (in un altro gruppo) membri, movimenti
  o chiavi con gli id del file, o un id citato dallo storico. Le chiavi dei nomi protetti vengono ripristinate:
  i dispositivi che avevano la chiave continuano a funzionare con il link nuovo.
- `newIds=true`: rigenera tutti gli id e rimappa i riferimenti (pagante, quote, `actorMemberId`, `entityId`,
  `batchId` e gli id dentro gli snapshot `before`/`after`: i campi `id` e quelli che finiscono per `Id`). Il nome
  del gruppo prende il suffisso ` (copia)` (se resta entro 100 caratteri) e le chiavi dei nomi protetti si scartano
  (`memberKeys: 0` nella risposta).
- Lo storico viene reinserito con `createdAt` originale e nello stesso ordine; gli id degli eventi sono sempre nuovi
  e `revertsEventId` viene rimappato. In coda si aggiunge un evento `restored` di tipo `group`, attore `admin`,
  con il riepilogo in `after` (`source: "backup"`, `originalGroupId`, `newIds`, conteggi).
- `tokenRotatedAt` del gruppo è l'istante del ripristino; `createdAt` e l'archiviazione sono quelli del file.

Errori: `400` (ValidationProblem: in `errors` un elenco per percorso, es. `entries[3]`, con messaggi tipo
«Movimento 4: la somma delle quote…»; al massimo 30 errori, poi la validazione si ferma) per JSON non valido,
file che non è un backup, `formatVersion` diversa da 1, campi mancanti o fuori dalle regole dell'API, riferimenti
a membri che non sono nel file, somma delle quote diversa dal totale, valuta estera incoerente, `revertsEventId`
che non indica un evento precedente del file; `413` oltre i 25 MB; `415` per altri tipi di contenuto. Limiti di
conteggio (`400`): 5.000 membri, 20.000 chiavi, 100.000 movimenti, 500.000 eventi, 200 quote per movimento.
I testi vengono normalizzati come nell'API (spazi esterni tolti; IBAN e PayPal.me come in
[Dati di pagamento](#dati-di-pagamento), con le stesse regole); i campi sconosciuti vengono ignorati. I backup fatti
prima dei dati di pagamento non hanno `payment` e si ripristinano come sempre (`formatVersion` resta 1).

```text
GroupBackupDto   { format: "pandacount-backup", formatVersion: 1, exportedAt,
                   group:      { id, name, currency, createdAt, archivedAt|null },
                   members:    { id, name, createdAt, archivedAt|null, payment?: MemberPaymentDto|null }[],
                   memberKeys: { id, memberId, keyHash, label|null, createdAt, lastUsedAt|null }[],
                                  // solo chiavi di dispositivo; keyHash = SHA-256 in base64 (32 byte)
                   entries:    { id, date, type, description, category|null, paidById, totalCents,
                                 originalCurrency|null, originalTotalCents|null, exchangeRate|null,
                                 version, createdAt, updatedAt, deletedAt|null,
                                 shares: { memberId, amountCents, originalAmountCents|null }[] }[],
                   auditEvents: { id, createdAt, actor, actorMemberId|null, actorVerified, action, entityType,
                                  entityId|null, before|null, after|null, revertsEventId|null, batchId|null }[] }
                                  // id vale solo dentro il file (per revertsEventId)
RestoreGroupResultDto { group: AdminGroupDto, link: GroupLinkDto, newIds, members, entries, auditEvents, memberKeys }
```

## DTO principali

```text
MeDto            { group: GroupDto, member: MemberDto | null }
GroupDto         { id, name, currency, isArchived }
MemberDto        { id, name, isArchived, createdAt, isProtected, payment: MemberPaymentDto|null }
MemberPaymentDto { iban|null, paypalMe|null, note|null }   // vedi Dati di pagamento
RegisterMemberKeyRequest { label?, kind? }      // kind = device (default) | link; label = nome del dispositivo (max 60)
MemberKeyDto     { id, kind, label|null, createdAt, lastUsedAt|null, expiresAt|null, isCurrent }
                   // isCurrent: è la chiave presentata da questa richiesta; expiresAt solo per kind = link;
                   // lastUsedAt è aggiornato al massimo una volta l'ora
CreateMemberRequest { name }
UpdateMemberRequest { name?, isArchived?, payment? }   // payment sostituisce tutti i dati di pagamento

EntryDto         { id, date, type, description, category|null, paidById, paidByName,
                   totalCents, shares: EntryShareDto[], createdAt, updatedAt, deletedAt|null,
                   version, originalCurrency|null, originalTotalCents|null, exchangeRate|null }
                   // totalCents e quote sempre nella valuta del gruppo; i tre campi "original*"/exchangeRate
                   // sono tutti null o tutti valorizzati (vedi Valuta estera); version: vedi Concorrenza
EntryShareDto    { memberId, memberName, amountCents, originalAmountCents|null }
EntryCurrencyDto { currency, exchangeRate }
EntryRequest     { date, type, description, paidById, totalCents, splitMode, shares: ShareInput[], category?,
                   originalCurrency?, exchangeRate?, expectedVersion? }
                   // con originalCurrency + exchangeRate, totalCents e gli amountCents delle quote
                   // sono nella valuta originale
ShareInput       { memberId, amountCents?, weight? }
                   splitMode = exact   → amountCents per ogni quota, somma = totalCents
                             = equal   → solo memberId; resto in centesimi, uno a testa, ai primi
                                         nell'ordine dei partecipanti
                             = weights → weight intero > 0; resti più grandi (a parità, il primo)
                   Ordine dei partecipanti: nome con confronto ordinale (unità UTF-16, maiuscole prima
                   delle minuscole, nessuna regola di cultura), poi id (Guid.CompareTo, uguale al
                   confronto delle stringhe esadecimali minuscole). In JavaScript è il confronto nativo "<".
                   La logica è in PandaCount.Shared/SplitCalculator.cs; docs/split-vectors.json (generato dai
                   test C#, UPDATE_VECTORS=1) è verificato anche dai test del form.

BalancesResponse { currency, balances: BalanceDto[] }
BalanceDto       { memberId, memberName, isArchived, paidCents, owedCents, balanceCents }
SettlementDto    { fromMemberId, fromName, toMemberId, toName, amountCents }

AuditEventDto    { id, createdAt, actor, actorMemberId|null, action, entityType, entityId|null,
                   before|null, after|null, actorVerified, revertsEventId|null, batchId|null }
                   // before/after: snapshot JSON (es. EntryDto, con version e campi della valuta originale;
                   // gli snapshot scritti prima di queste funzioni non li hanno)
                   // actorVerified: l'attore è un membro protetto e la richiesta aveva una sua chiave valida
                   // revertsEventId: per action = reverted, id dell'evento annullato
                   // batchId: uguale per tutti gli eventi nati dalla stessa operazione
   action     = created | updated | deleted | restored | imported | tokenRotated | reverted
              | memberKeyAdded | memberKeyRemoved | memberKeysReset   // entityType member; snapshot
                { id, name, device|null, devices, viaLink }: mai chiavi o hash
   entityType = entry | member | import | group

ImportResultDto  { dryRun, imported, totalRows, entriesToImport, duplicates, newMembers: string[],
                   errors: { row, message, file|null }[], skippedDeleted }
                   // row parte da 1 in ogni file; 0 = errore sul file intero; file = nome nel multipart
                   // totalRows = entriesToImport + duplicates + skippedDeleted

PagedResult<T>   { items: T[], page, pageSize, totalCount }

AdminGroupDto    { id, name, currency, isArchived, createdAt, tokenRotatedAt, memberCount, entryCount, lastActivityAt|null }
CreateGroupRequest { name, currency? }          // default EUR
UpdateGroupRequest { name?, isArchived?, currency? }   // currency: solo l'etichetta, nessuna conversione
DeleteGroupRequest { confirmName }
GroupLinkDto     { accessToken, linkPath }      // linkPath = "/g#<token>"
CreatedGroupDto  { group: AdminGroupDto, link: GroupLinkDto }
AdminMemberDto   { id, name, isArchived, keyCount }   // keyCount = dispositivi che proteggono il nome
```

## Convenzione dei saldi

Saldo positivo = il membro deve ricevere; negativo = deve dare. Per ogni movimento non cancellato:

| Tipo | Pagante | Membri nelle quote |
|---|---|---|
| `expense` (spesa) | + totale | − quota |
| `transfer` (trasferimento: il pagante dà soldi ai membri) | + totale | − quota |
| `income` (entrata ricevuta dal pagante, spettante ai membri) | − totale | + quota |

## Formato Tricount (import/export)

```json
[{ "date": "2026-12-05", "type": "expense", "description": "Pizza 🍕", "category": "UNCATEGORIZED",
   "paid_by": "Anna", "total": 33.34, "shares": { "Anna": 11.12, "Bruno": 11.11, "Carla": 11.11 } },
 { "date": "2026-12-06", "type": "reimbursement", "description": "Rimborso", "category": "UNCATEGORIZED",
   "paid_by": "Bruno", "total": 40, "shares": { "Anna": 40 } }]
```

`type`: `expense`, `income`, `transfer` o `reimbursement` (= `transfer`). Campo facoltativo
`deleted` (solo export con `includeDeleted=true`): l'import salta quelle righe.

Solo negli export di PandaCount, per i movimenti in valuta estera, quattro campi in più (tutti o nessuno):

```json
{ "date": "2026-12-05", "type": "expense", "description": "Cena a New York", "paid_by": "Anna",
  "total": 92.25, "shares": { "Anna": 30.75, "Bruno": 61.5 },
  "original_currency": "USD", "original_total": 100, "exchange_rate": 0.9225,
  "original_shares": { "Anna": 33.33, "Bruno": 66.67 } }
```

`total` e `shares` restano nella valuta del gruppo. L'import li conserva dopo aver controllato che siano
coerenti: `total = round(original_total × exchange_rate)`, somma di `original_shares` = `original_total`,
ogni membro con una quota ha anche la quota originale, `original_currency` (tre lettere maiuscole) diversa
dalla valuta del gruppo in cui si importa; altrimenti la riga è un errore (`422`). Le quote in `shares`
sono prese dal file così come sono. I file di Tricount non hanno questi campi e si importano come prima.

Duplicato = stessa data, tipo, descrizione, pagante, totale e quote di un movimento non cancellato
dello stesso gruppo (dopo la normalizzazione: spazi esterni tolti). I membri mancanti vengono creati per nome.
