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
| `Authorization: Bearer <Admin__Token>` | `/api/admin/*` | Token di amministrazione dell'istanza. Mai in `localStorage`. |

- Il token sta nel **fragment** del link: il client lo legge da `location.hash`, lo salva in
  `localStorage`, lo toglie dall'URL con `history.replaceState` e lo manda in ogni chiamata.
- Gli export si scaricano con `fetch` e l'header `Authorization`, mai con il token in query string.
- `401` token mancante o sbagliato; `429` troppi tentativi sbagliati dallo stesso IP (o troppe
  richieste per token, o troppi import/export): rispettare `Retry-After`. Il limite sui tentativi
  sbagliati non blocca mai un token valido.
- Un gruppo archiviato è in sola lettura: tutte le richieste di modifica (POST/PUT/DELETE) rispondono `409`.
- `409` anche per una modifica concorrente che viola un vincolo (es. due "Aggiungi membro" con lo stesso nome).
- Un id che appartiene a un altro gruppo risponde sempre `404`.
- `403` con `code` nel `ProblemDetails` per i nomi protetti: `member_key_required` (manca la chiave),
  `member_key_invalid` (chiave sbagliata o non più valida: il client la elimina e torna a "Chi sei?"),
  `member_protected` (rinomina/archivia/elimina di un membro protetto da parte di altri).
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
| PUT | `/api/members/{id}` | `UpdateMemberRequest` | `MemberDto` (rinomina/archivia); `403` `member_protected` se il membro è protetto e la richiesta non ha la sua chiave |
| DELETE | `/api/members/{id}` | | `204`; `409` se ha movimenti (va archiviato); `403` `member_protected` come sopra |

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
| GET | `/api/entries/{id}` | | `EntryDto` |
| POST | `/api/entries` | `EntryRequest` | `201 EntryDto` |
| PUT | `/api/entries/{id}` | `EntryRequest` | `EntryDto` (`409` se cancellato) |
| DELETE | `/api/entries/{id}` | | `204` (cancellazione logica) |
| POST | `/api/entries/{id}/restore` | | `EntryDto` (`409` se non cancellato) |
| GET | `/api/entries/{id}/history` | | `AuditEventDto[]` dal più vecchio |

### Saldi
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/balances` | `BalancesResponse` (somma dei saldi sempre 0) |
| GET | `/api/settlements` | `SettlementDto[]`. "Segna come pagato" = `POST /api/entries` con `type: transfer`, `paidById: fromMemberId`, `splitMode: exact`, una quota a `toMemberId` di `amountCents`. |

### Storico
| Metodo | Percorso | Risposta |
|---|---|---|
| GET | `/api/audit` | `PagedResult<AuditEventDto>` dal più recente; filtri `entityType`, `entityId`, `actor`, `actorMemberId`, `action`, `from`, `to`, `page`, `pageSize` |

### Import ed export (limite dedicato di richieste al minuto)
| Metodo | Percorso | Note |
|---|---|---|
| POST | `/api/import/tricount?dryRun=false` | Corpo JSON (array Tricount) oppure `multipart/form-data` con **uno o più** file nel campo `file` (es. spese + rimborsi). Max 5 MB in tutto, 10.000 righe in tutto. `200 ImportResultDto`; con righe sbagliate `422 ImportResultDto` con `errors` (con `file`) e niente importato. |
| GET | `/api/export/entries.json` | Array nel formato Tricount (reimportabile). Filtri come l'elenco movimenti. I `transfer` escono come `"type": "reimbursement"`; con `includeDeleted=true` i cancellati hanno `"deleted": true`. |
| GET | `/api/export/entries.csv` | `;`, BOM UTF-8, importi `1234,50`, una colonna per membro. Nell'OpenAPI: `string`/`binary`. |
| GET | `/api/export/audit.json` | `AuditEventDto[]`, filtri come `/api/audit`. |
| GET | `/api/export/audit.csv` | Storico in CSV; l'ultima colonna, `Verificato`, è `sì`/`no` (`actorVerified`). |

Nel CSV le celle che iniziano con `=`, `+`, `-`, `@`, tab o a capo sono precedute da `'`.

### Amministrazione (`Admin__Token`)
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/admin/groups` | | `AdminGroupDto[]` |
| POST | `/api/admin/groups` | `CreateGroupRequest` | `201 CreatedGroupDto` — **il link si vede solo qui** |
| PUT | `/api/admin/groups/{id}` | `UpdateGroupRequest` | `AdminGroupDto` (rinomina, archivia) |
| POST | `/api/admin/groups/{id}/rotate-token` | | `GroupLinkDto` — il link vecchio smette di funzionare. Le chiavi dei dispositivi restano valide con il link nuovo; i link personali non usati decadono. |
| GET | `/api/admin/groups/{id}/members` | | `AdminMemberDto[]` con il numero di dispositivi per membro |
| DELETE | `/api/admin/groups/{id}/members/{memberId}/keys` | | `204`: azzera le chiavi del membro (il nome torna non protetto) |
| DELETE | `/api/admin/groups/{id}` | `DeleteGroupRequest` | `204`; `400` se `confirmName` non è il nome esatto |

Senza `Admin__Token` configurato (solo in sviluppo) `/api/admin/*` risponde `503`.

## DTO principali

```text
MeDto            { group: GroupDto, member: MemberDto | null }
GroupDto         { id, name, currency, isArchived }
MemberDto        { id, name, isArchived, createdAt, isProtected }
RegisterMemberKeyRequest { label?, kind? }      // kind = device (default) | link; label = nome del dispositivo (max 60)
MemberKeyDto     { id, kind, label|null, createdAt, lastUsedAt|null, expiresAt|null, isCurrent }
                   // isCurrent: è la chiave presentata da questa richiesta; expiresAt solo per kind = link;
                   // lastUsedAt è aggiornato al massimo una volta l'ora
CreateMemberRequest { name }
UpdateMemberRequest { name?, isArchived? }

EntryDto         { id, date, type, description, category|null, paidById, paidByName,
                   totalCents, shares: EntryShareDto[], createdAt, updatedAt, deletedAt|null }
EntryShareDto    { memberId, memberName, amountCents }
EntryRequest     { date, type, description, paidById, totalCents, splitMode, shares: ShareInput[], category? }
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
                   before|null, after|null, actorVerified }   // before/after: snapshot JSON (es. EntryDto)
                   // actorVerified: l'attore è un membro protetto e la richiesta aveva una sua chiave valida
   action     = created | updated | deleted | restored | imported | tokenRotated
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
UpdateGroupRequest { name?, isArchived? }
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

Duplicato = stessa data, tipo, descrizione, pagante, totale e quote di un movimento non cancellato
dello stesso gruppo (dopo la normalizzazione: spazi esterni tolti). I membri mancanti vengono creati per nome.
