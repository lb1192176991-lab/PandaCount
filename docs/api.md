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
- Tutte le risposte di `/api/*` hanno `Cache-Control: no-store`.

## Accesso

| Header | Dove | Significato |
|---|---|---|
| `Authorization: Bearer <token del gruppo>` | tutto `/api/*` tranne `/api/admin/*` | Il token del link `https://<host>/g#<token>`. Il gruppo della richiesta si ricava da qui. |
| `X-PandaCount-Member: <id membro>` | facoltativo | Membro scelto in "Chi sei?": finisce come `actor` nello storico. Se manca, `actor` è `anonimo`. Se non è un membro del gruppo → 400. |
| `Authorization: Bearer <Admin__Token>` | `/api/admin/*` | Token di amministrazione dell'istanza. Mai in `localStorage`. |

- Il token sta nel **fragment** del link: il client lo legge da `location.hash`, lo salva in
  `localStorage`, lo toglie dall'URL con `history.replaceState` e lo manda in ogni chiamata.
- Gli export si scaricano con `fetch` e l'header `Authorization`, mai con il token in query string.
- `401` token mancante o sbagliato; `429` troppi tentativi sbagliati dallo stesso IP (o troppe
  richieste per token, o troppi import/export): rispettare `Retry-After`.
- Un gruppo archiviato è in sola lettura: le richieste di modifica rispondono `409`.
- Un id che appartiene a un altro gruppo risponde sempre `404`.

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
| PUT | `/api/members/{id}` | `UpdateMemberRequest` | `MemberDto` (rinomina/archivia) |
| DELETE | `/api/members/{id}` | | `204`; `409` se ha movimenti (va archiviato) |

### Movimenti
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/entries` | | `PagedResult<EntryDto>`; filtri `q`, `memberId`, `from`, `to`, `category`, `type`, `includeDeleted`, `page`, `pageSize` (max 500) |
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
| POST | `/api/import/tricount?dryRun=false` | Corpo JSON (array Tricount) oppure `multipart/form-data` con campo `file`. Max 5 MB, 10.000 righe. `200 ImportResultDto`; con righe sbagliate `422 ImportResultDto` con `errors` e niente importato. |
| GET | `/api/export/entries.json` | Array nel formato Tricount (reimportabile). Filtri come l'elenco movimenti. |
| GET | `/api/export/entries.csv` | `;`, BOM UTF-8, importi `1234,50`, una colonna per membro. |
| GET | `/api/export/audit.json` | `AuditEventDto[]`, filtri come `/api/audit`. |
| GET | `/api/export/audit.csv` | Storico in CSV. |

Nel CSV le celle che iniziano con `=`, `+`, `-`, `@`, tab o a capo sono precedute da `'`.

### Amministrazione (`Admin__Token`)
| Metodo | Percorso | Corpo | Risposta |
|---|---|---|---|
| GET | `/api/admin/groups` | | `AdminGroupDto[]` |
| POST | `/api/admin/groups` | `CreateGroupRequest` | `201 CreatedGroupDto` — **il link si vede solo qui** |
| PUT | `/api/admin/groups/{id}` | `UpdateGroupRequest` | `AdminGroupDto` (rinomina, archivia) |
| POST | `/api/admin/groups/{id}/rotate-token` | | `GroupLinkDto` — il link vecchio smette di funzionare |
| DELETE | `/api/admin/groups/{id}` | `DeleteGroupRequest` | `204`; `400` se `confirmName` non è il nome esatto |

Senza `Admin__Token` configurato (solo in sviluppo) `/api/admin/*` risponde `503`.

## DTO principali

```text
MeDto            { group: GroupDto, member: MemberDto | null }
GroupDto         { id, name, currency, isArchived }
MemberDto        { id, name, isArchived, createdAt }
CreateMemberRequest { name }
UpdateMemberRequest { name?, isArchived? }

EntryDto         { id, date, type, description, category|null, paidById, paidByName,
                   totalCents, shares: EntryShareDto[], createdAt, updatedAt, deletedAt|null }
EntryShareDto    { memberId, memberName, amountCents }
EntryRequest     { date, type, description, paidById, totalCents, splitMode, shares: ShareInput[], category? }
ShareInput       { memberId, amountCents?, weight? }
                   splitMode = exact   → amountCents per ogni quota, somma = totalCents
                             = equal   → solo memberId; resto in centesimi ai primi per nome
                             = weights → weight intero > 0; resti più grandi
                   La stessa logica è in PandaCount.Shared/SplitCalculator.cs (da replicare nel form).

BalancesResponse { currency, balances: BalanceDto[] }
BalanceDto       { memberId, memberName, isArchived, paidCents, owedCents, balanceCents }
SettlementDto    { fromMemberId, fromName, toMemberId, toName, amountCents }

AuditEventDto    { id, createdAt, actor, actorMemberId|null, action, entityType, entityId|null,
                   before|null, after|null }   // before/after: snapshot JSON (es. EntryDto)
   action     = created | updated | deleted | restored | imported | tokenRotated
   entityType = entry | member | import | group

ImportResultDto  { dryRun, imported, totalRows, entriesToImport, duplicates, newMembers: string[],
                   errors: { row, message }[] }   // row parte da 1; 0 = errore sul file intero

PagedResult<T>   { items: T[], page, pageSize, totalCount }

AdminGroupDto    { id, name, currency, isArchived, createdAt, tokenRotatedAt, memberCount, entryCount, lastActivityAt|null }
CreateGroupRequest { name, currency? }          // default EUR
UpdateGroupRequest { name?, isArchived? }
DeleteGroupRequest { confirmName }
GroupLinkDto     { accessToken, linkPath }      // linkPath = "/g#<token>"
CreatedGroupDto  { group: AdminGroupDto, link: GroupLinkDto }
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
   "paid_by": "Anna", "total": 33.34, "shares": { "Anna": 11.12, "Bruno": 11.11, "Carla": 11.11 } }]
```

Duplicato = stessa data, descrizione, pagante, totale e quote di un movimento non cancellato
dello stesso gruppo. I membri mancanti vengono creati per nome.
