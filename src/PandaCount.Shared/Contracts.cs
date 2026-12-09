using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace PandaCount.Shared;

// Contratti JSON dell'API. Tutti gli importi sono in centesimi interi (long).
// Le date dei movimenti sono DateOnly ("yyyy-MM-dd"), i timestamp sono UTC.

/// <summary>
/// Tipo di movimento. Convenzione per i saldi (saldo = quanto il membro deve ricevere):
/// <list type="bullet">
/// <item><c>expense</c>: il pagante anticipa il totale (+totale), ogni quota è quanto deve quel membro (-quota).</item>
/// <item><c>transfer</c>: il pagante dà soldi ai membri delle quote (+totale al pagante, -quota a chi riceve): stesso segno di expense.</item>
/// <item><c>income</c>: il "pagante" riceve il totale che spetta ai membri delle quote: segno invertito (-totale al pagante, +quota ai membri).</item>
/// </list>
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter<EntryType>))]
public enum EntryType
{
    [JsonStringEnumMemberName("expense")] Expense,
    [JsonStringEnumMemberName("transfer")] Transfer,
    [JsonStringEnumMemberName("income")] Income,
}

/// <summary>Modalità di divisione accettate in creazione/modifica. In database finiscono sempre gli importi.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<SplitMode>))]
public enum SplitMode
{
    /// <summary>Importi esatti: ogni quota indica <c>amountCents</c>; la somma deve essere uguale al totale.</summary>
    [JsonStringEnumMemberName("exact")] Exact,

    /// <summary>Parti uguali tra i membri elencati; i centesimi di resto vanno ai primi in ordine di nome (poi id).</summary>
    [JsonStringEnumMemberName("equal")] Equal,

    /// <summary>Quote/pesi: ogni quota indica <c>weight</c> (intero positivo); resti ai resti più grandi.</summary>
    [JsonStringEnumMemberName("weights")] Weights,
}

[JsonConverter(typeof(JsonStringEnumConverter<AuditAction>))]
public enum AuditAction
{
    [JsonStringEnumMemberName("created")] Created,
    [JsonStringEnumMemberName("updated")] Updated,
    [JsonStringEnumMemberName("deleted")] Deleted,
    [JsonStringEnumMemberName("restored")] Restored,
    [JsonStringEnumMemberName("imported")] Imported,
    [JsonStringEnumMemberName("tokenRotated")] TokenRotated,

    /// <summary>Un dispositivo ha registrato una chiave per un membro (entità <c>member</c>): con la prima il nome diventa protetto.</summary>
    [JsonStringEnumMemberName("memberKeyAdded")] MemberKeyAdded,

    /// <summary>Un membro ha rimosso la chiave di un suo dispositivo; tolta l'ultima, il nome non è più protetto.</summary>
    [JsonStringEnumMemberName("memberKeyRemoved")] MemberKeyRemoved,

    /// <summary>L'amministrazione ha azzerato le chiavi di un membro.</summary>
    [JsonStringEnumMemberName("memberKeysReset")] MemberKeysReset,

    /// <summary>
    /// Una modifica precedente è stata annullata: l'evento riporta l'entità a com'era prima e indica
    /// l'evento annullato in <c>revertsEventId</c>.
    /// </summary>
    [JsonStringEnumMemberName("reverted")] Reverted,
}

/// <summary>Tipo di chiave di un membro.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<MemberKeyKind>))]
public enum MemberKeyKind
{
    /// <summary>Chiave di un dispositivo: accompagna <c>X-PandaCount-Member</c> e rende il nome protetto.</summary>
    [JsonStringEnumMemberName("device")] Device,

    /// <summary>
    /// Chiave di un link personale: vale una volta sola, fino alla scadenza, e serve soltanto a far registrare
    /// la chiave di un altro dispositivo.
    /// </summary>
    [JsonStringEnumMemberName("link")] Link,
}

[JsonConverter(typeof(JsonStringEnumConverter<AuditEntityType>))]
public enum AuditEntityType
{
    [JsonStringEnumMemberName("entry")] Entry,
    [JsonStringEnumMemberName("member")] Member,
    [JsonStringEnumMemberName("import")] Import,
    [JsonStringEnumMemberName("group")] Group,
}

/// <summary>Conversione tra enum e la stringa usata in JSON, database e file Tricount.</summary>
public static class EnumStrings
{
    public static string ToWire<T>(this T value) where T : struct, Enum =>
        typeof(T).GetField(value.ToString())!
            .GetCustomAttributes(typeof(JsonStringEnumMemberNameAttribute), false)
            .Cast<JsonStringEnumMemberNameAttribute>()
            .FirstOrDefault()?.Name ?? value.ToString();

    public static bool TryParseWire<T>(string? text, out T value) where T : struct, Enum
    {
        foreach (var v in Enum.GetValues<T>())
        {
            if (string.Equals(v.ToWire(), text, StringComparison.Ordinal))
            {
                value = v;
                return true;
            }
        }
        value = default;
        return false;
    }

    public static T ParseWire<T>(string text) where T : struct, Enum =>
        TryParseWire<T>(text, out var v) ? v : throw new FormatException($"Valore non valido per {typeof(T).Name}: {text}");
}

/// <summary>Limiti di validazione comuni ad API e import.</summary>
public static class Limits
{
    /// <summary>
    /// Importo massimo di un movimento: 10^11 centesimi (1 miliardo di euro). Sta ampiamente nei
    /// Number di JavaScript (2^53) e rende impossibili gli overflow nelle somme.
    /// </summary>
    public const long MaxAmountCents = 100_000_000_000;

    /// <summary>Peso massimo di una quota nella divisione per pesi.</summary>
    public const int MaxWeight = 1_000_000;

    /// <summary>Quote massime per movimento (API e import).</summary>
    public const int MaxSharesPerEntry = 200;

    /// <summary>Membri nuovi massimi creati da un import.</summary>
    public const int MaxNewMembersPerImport = 500;

    /// <summary>
    /// Cambio massimo (unità di valuta del gruppo per 1 unità di valuta originale). Con 8 decimali sono al
    /// massimo 15 cifre significative: il valore passa senza perdite anche per i Number di JavaScript.
    /// </summary>
    public const int MaxExchangeRate = 1_000_000;

    /// <summary>Decimali massimi di un cambio.</summary>
    public const int ExchangeRateDecimals = 8;

    /// <summary>
    /// Testo ammesso nei campi a riga singola (nomi, descrizioni, categorie, filtri): niente caratteri
    /// di controllo (es. NUL) e niente surrogati UTF-16 isolati.
    /// </summary>
    public static bool IsCleanText(string? text)
    {
        if (text is null) return true;
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (char.IsControl(c)) return false;
            if (char.IsHighSurrogate(c))
            {
                if (i + 1 >= text.Length || !char.IsLowSurrogate(text[i + 1])) return false;
                i++;
            }
            else if (char.IsLowSurrogate(c)) return false;
        }
        return true;
    }
}

/// <summary>Nomi degli header HTTP usati dal client.</summary>
public static class PandaCountHeaders
{
    /// <summary>
    /// Id del membro scelto in "Chi sei?". Facoltativo. Non è un'identità verificata, tranne per i membri con il
    /// nome protetto: per loro vale solo insieme a <see cref="MemberKey"/>.
    /// </summary>
    public const string Member = "X-PandaCount-Member";

    /// <summary>
    /// Chiave segreta del membro salvata sul dispositivo (43 caratteri base64url, 256 bit). Obbligatoria con
    /// <see cref="Member"/> se il nome è protetto. Nella registrazione di una chiave può portare la chiave di un link personale.
    /// </summary>
    public const string MemberKey = "X-PandaCount-Member-Key";

    /// <summary>Chiave nuova da registrare (<c>POST /api/members/{id}/keys</c>). Il server ne salva solo l'hash.</summary>
    public const string NewMemberKey = "X-PandaCount-New-Member-Key";

    /// <summary>
    /// Chiave di idempotenza della creazione di un movimento (<c>POST /api/entries</c>): un UUID generato dal client.
    /// La stessa chiave ripetuta nello stesso gruppo non crea un secondo movimento: la risposta è il movimento già creato.
    /// </summary>
    public const string IdempotencyKey = "Idempotency-Key";

    /// <summary>Header della risposta: <c>true</c> se la creazione è una ripetizione di una richiesta già eseguita.</summary>
    public const string IdempotentReplayed = "Idempotent-Replayed";
}

/// <summary>Valori di <c>code</c> nei ProblemDetails: 403 legati ai nomi protetti e 409 di concorrenza sui movimenti.</summary>
public static class ProblemCodes
{
    /// <summary>
    /// 409: il movimento è stato modificato da qualcun altro (la versione attesa non è quella attuale, oppure
    /// due richieste sono arrivate insieme). Quando è nota, il ProblemDetails porta la versione attuale in
    /// <see cref="CurrentVersionExtension"/>.
    /// </summary>
    public const string EntryConflict = "entry_conflict";

    /// <summary>Nome del campo del ProblemDetails con la versione attuale del movimento (<see cref="EntryConflict"/>).</summary>
    public const string CurrentVersionExtension = "currentVersion";

    /// <summary>Il nome è protetto e la richiesta non ha <c>X-PandaCount-Member-Key</c>.</summary>
    public const string MemberKeyRequired = "member_key_required";

    /// <summary>La chiave presentata non vale (sbagliata, rimossa, azzerata dall'amministrazione, link personale già usato o scaduto).</summary>
    public const string MemberKeyInvalid = "member_key_invalid";

    /// <summary>Il membro è protetto: lo può rinominare, archiviare o eliminare, o cambiarne i dati di pagamento, solo chi ne ha la chiave.</summary>
    public const string MemberProtected = "member_protected";

    /// <summary>
    /// 422: la chiave di idempotenza è già stata usata nel gruppo per creare un movimento con dati diversi. Il
    /// ProblemDetails porta l'id del movimento creato con quella chiave (<see cref="EntryIdExtension"/>) e la sua
    /// versione attuale (<see cref="CurrentVersionExtension"/>).
    /// </summary>
    public const string IdempotencyKeyReused = "idempotency_key_reused";

    /// <summary>Nome del campo del ProblemDetails con l'id del movimento (<see cref="IdempotencyKeyReused"/>).</summary>
    public const string EntryIdExtension = "entryId";
}

public sealed record PagedResult<T>(IReadOnlyList<T> Items, int Page, int PageSize, int TotalCount);

/// <summary>Totale delle spese di un mese ("yyyy-MM"), in centesimi, e numero di spese.</summary>
public sealed record MonthlyTotalDto(string Month, long ExpensesCents, int ExpenseCount);

public sealed record GroupDto(Guid Id, string Name, string Currency, bool IsArchived);

public sealed record MeDto(GroupDto Group, MemberDto? Member);

// --- Amministrazione (/api/admin/*, protetta da Admin__Token) ---

/// <summary>Gruppo visto dall'amministrazione, con qualche statistica.</summary>
public sealed record AdminGroupDto(
    Guid Id,
    string Name,
    string Currency,
    bool IsArchived,
    DateTimeOffset CreatedAt,
    DateTimeOffset TokenRotatedAt,
    int MemberCount,
    int EntryCount,
    DateTimeOffset? LastActivityAt);

/// <summary>Creazione di un gruppo. Valuta ISO 4217 (default EUR).</summary>
public sealed record CreateGroupRequest(string Name, string? Currency = null);

/// <summary>
/// Modifica di un gruppo: i campi null restano invariati. Un gruppo archiviato è in sola lettura.
/// <c>Currency</c> (ISO 4217) corregge solo l'etichetta della valuta: gli importi non vengono convertiti.
/// </summary>
public sealed record UpdateGroupRequest(string? Name = null, bool? IsArchived = null, string? Currency = null);

/// <summary>Cancellazione definitiva: va ripetuto il nome esatto del gruppo.</summary>
public sealed record DeleteGroupRequest(string ConfirmName);

/// <summary>
/// Link d'accesso di un gruppo. Il token in chiaro compare solo in questa risposta
/// (creazione o rotazione): in database c'è solo il suo hash. Il link è <c>/g#&lt;token&gt;</c>.
/// </summary>
public sealed record GroupLinkDto(string AccessToken, string LinkPath);

public sealed record CreatedGroupDto(AdminGroupDto Group, GroupLinkDto Link);

/// <summary>
/// <c>IsProtected</c>: il membro ha almeno una chiave di dispositivo, quindi il nome si usa solo con la chiave.
/// <c>Payment</c>: dati di pagamento (IBAN, PayPal.me, nota); null se non ne ha indicato nessuno.
/// </summary>
public sealed record MemberDto(
    Guid Id,
    string Name,
    bool IsArchived,
    DateTimeOffset CreatedAt,
    bool IsProtected = false,
    MemberPaymentDto? Payment = null);

/// <summary>
/// Registrazione di una chiave. La chiave non sta nel corpo: va nell'header <c>X-PandaCount-New-Member-Key</c>.
/// <c>Label</c> è il nome del dispositivo (facoltativo). <c>Kind</c> <c>link</c> crea la chiave di un link personale.
/// </summary>
public sealed record RegisterMemberKeyRequest(string? Label = null, MemberKeyKind Kind = MemberKeyKind.Device);

/// <summary>
/// Una chiave del membro, senza il valore né l'hash. <c>IsCurrent</c>: è quella presentata da questa richiesta.
/// <c>ExpiresAt</c> c'è solo per le chiavi dei link personali.
/// </summary>
public sealed record MemberKeyDto(
    Guid Id,
    MemberKeyKind Kind,
    string? Label,
    DateTimeOffset CreatedAt,
    DateTimeOffset? LastUsedAt,
    DateTimeOffset? ExpiresAt,
    bool IsCurrent);

/// <summary>Membro visto dall'amministrazione, con il numero di dispositivi che ne proteggono il nome.</summary>
public sealed record AdminMemberDto(Guid Id, string Name, bool IsArchived, int KeyCount);

public sealed record CreateMemberRequest(string Name);

/// <summary>
/// Modifica di un membro: i campi null restano invariati. <c>Payment</c>, se c'è, sostituisce tutti i dati di
/// pagamento: un campo null o vuoto toglie quel dato.
/// </summary>
public sealed record UpdateMemberRequest(string? Name = null, bool? IsArchived = null, MemberPaymentDto? Payment = null);

/// <summary>
/// Quota di un movimento. <c>AmountCents</c> è sempre nella valuta del gruppo. <c>OriginalAmountCents</c> c'è solo
/// nei movimenti in valuta estera: è la quota nella valuta originale (la somma è <c>OriginalTotalCents</c>).
/// </summary>
public sealed record EntryShareDto(Guid MemberId, string MemberName, long AmountCents, long? OriginalAmountCents = null);

/// <summary>
/// Movimento. <c>TotalCents</c> e le quote sono sempre nella valuta del gruppo. <c>Version</c> parte da 1 e cresce
/// di 1 a ogni modifica, eliminazione o ripristino. <c>OriginalCurrency</c>, <c>OriginalTotalCents</c> ed
/// <c>ExchangeRate</c> sono valorizzati (tutti e tre) solo per i movimenti inseriti in valuta estera.
/// </summary>
public sealed record EntryDto(
    Guid Id,
    DateOnly Date,
    EntryType Type,
    string Description,
    string? Category,
    Guid PaidById,
    string PaidByName,
    long TotalCents,
    IReadOnlyList<EntryShareDto> Shares,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? DeletedAt,
    int Version = 1,
    string? OriginalCurrency = null,
    long? OriginalTotalCents = null,
    decimal? ExchangeRate = null);

/// <summary>Valuta originale già usata nel gruppo, con il cambio dell'ultimo movimento che l'ha usata.</summary>
public sealed record EntryCurrencyDto(string Currency, decimal ExchangeRate);

/// <summary>Quota in ingresso: per <c>exact</c> serve <c>AmountCents</c>, per <c>weights</c> serve <c>Weight</c>, per <c>equal</c> basta <c>MemberId</c>.</summary>
public sealed record ShareInput(
    Guid MemberId,
    [property: Range(0, Limits.MaxAmountCents)] long? AmountCents = null,
    [property: Range(1, Limits.MaxWeight)] int? Weight = null);

/// <summary>
/// Creazione o modifica di un movimento.
/// <list type="bullet">
/// <item><c>OriginalCurrency</c> + <c>ExchangeRate</c> (insieme, facoltativi): movimento in valuta estera. In quel caso
/// <c>TotalCents</c> e gli <c>AmountCents</c> delle quote sono nella valuta ORIGINALE; il server converte nella valuta
/// del gruppo. Il cambio è quante unità della valuta del gruppo vale 1 unità della valuta originale.</item>
/// <item><c>ExpectedVersion</c> (facoltativo, solo in modifica): se non è la versione attuale del movimento la
/// risposta è 409 con <c>code</c> <c>entry_conflict</c>.</item>
/// </list>
/// </summary>
public sealed record EntryRequest(
    DateOnly Date,
    EntryType Type,
    string Description,
    Guid PaidById,
    [property: Range(0, Limits.MaxAmountCents)] long TotalCents,
    SplitMode SplitMode,
    IReadOnlyList<ShareInput> Shares,
    string? Category = null,
    string? OriginalCurrency = null,
    decimal? ExchangeRate = null,
    int? ExpectedVersion = null);

public sealed record BalanceDto(Guid MemberId, string MemberName, bool IsArchived, long PaidCents, long OwedCents, long BalanceCents);

public sealed record BalancesResponse(string Currency, IReadOnlyList<BalanceDto> Balances);

public sealed record SettlementDto(Guid FromMemberId, string FromName, Guid ToMemberId, string ToName, long AmountCents);

/// <summary>
/// Evento dello storico. <c>RevertsEventId</c>: id dell'evento annullato (azione <c>reverted</c>).
/// <c>BatchId</c>: uguale per tutti gli eventi nati dalla stessa operazione (es. un import).
/// </summary>
public sealed record AuditEventDto(
    long Id,
    DateTimeOffset CreatedAt,
    string Actor,
    Guid? ActorMemberId,
    AuditAction Action,
    AuditEntityType EntityType,
    string? EntityId,
    JsonElement? Before,
    JsonElement? After,
    bool ActorVerified = false,
    long? RevertsEventId = null,
    Guid? BatchId = null);

/// <summary>Errore di una riga dell'import. <c>Row</c> parte da 1 (0 = errore sul file intero); <c>File</c> è il nome del file nel multipart.</summary>
public sealed record ImportRowError(int Row, string Message, string? File = null);

public sealed record ImportResultDto(
    bool DryRun,
    bool Imported,
    int TotalRows,
    int EntriesToImport,
    int Duplicates,
    IReadOnlyList<string> NewMembers,
    IReadOnlyList<ImportRowError> Errors,
    int SkippedDeleted);
