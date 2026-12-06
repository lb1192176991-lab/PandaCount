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

    /// <summary>Un membro ha registrato una passkey (entità <c>member</c>).</summary>
    [JsonStringEnumMemberName("passkeyRegistered")] PasskeyRegistered,

    /// <summary>Un membro ha rimosso una sua passkey.</summary>
    [JsonStringEnumMemberName("passkeyRemoved")] PasskeyRemoved,

    /// <summary>L'amministrazione ha azzerato le passkey di un membro.</summary>
    [JsonStringEnumMemberName("passkeysReset")] PasskeysReset,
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
    /// Id del membro scelto in "Chi sei?". Facoltativo. Non è un'identità verificata, tranne per i membri
    /// protetti da passkey: per loro vale solo insieme al cookie di sessione ottenuto con la passkey.
    /// </summary>
    public const string Member = "X-PandaCount-Member";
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

/// <summary>Modifica di un gruppo: i campi null restano invariati. Un gruppo archiviato è in sola lettura.</summary>
public sealed record UpdateGroupRequest(string? Name = null, bool? IsArchived = null);

/// <summary>Cancellazione definitiva: va ripetuto il nome esatto del gruppo.</summary>
public sealed record DeleteGroupRequest(string ConfirmName);

/// <summary>
/// Link d'accesso di un gruppo. Il token in chiaro compare solo in questa risposta
/// (creazione o rotazione): in database c'è solo il suo hash. Il link è <c>/g#&lt;token&gt;</c>.
/// </summary>
public sealed record GroupLinkDto(string AccessToken, string LinkPath);

public sealed record CreatedGroupDto(AdminGroupDto Group, GroupLinkDto Link);

public sealed record MemberDto(Guid Id, string Name, bool IsArchived, DateTimeOffset CreatedAt);

public sealed record CreateMemberRequest(string Name);

/// <summary>Modifica di un membro: i campi null restano invariati.</summary>
public sealed record UpdateMemberRequest(string? Name = null, bool? IsArchived = null);

public sealed record EntryShareDto(Guid MemberId, string MemberName, long AmountCents);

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
    DateTimeOffset? DeletedAt);

/// <summary>Quota in ingresso: per <c>exact</c> serve <c>AmountCents</c>, per <c>weights</c> serve <c>Weight</c>, per <c>equal</c> basta <c>MemberId</c>.</summary>
public sealed record ShareInput(
    Guid MemberId,
    [property: Range(0, Limits.MaxAmountCents)] long? AmountCents = null,
    [property: Range(1, Limits.MaxWeight)] int? Weight = null);

public sealed record EntryRequest(
    DateOnly Date,
    EntryType Type,
    string Description,
    Guid PaidById,
    [property: Range(0, Limits.MaxAmountCents)] long TotalCents,
    SplitMode SplitMode,
    IReadOnlyList<ShareInput> Shares,
    string? Category = null);

public sealed record BalanceDto(Guid MemberId, string MemberName, bool IsArchived, long PaidCents, long OwedCents, long BalanceCents);

public sealed record BalancesResponse(string Currency, IReadOnlyList<BalanceDto> Balances);

public sealed record SettlementDto(Guid FromMemberId, string FromName, Guid ToMemberId, string ToName, long AmountCents);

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
    bool ActorVerified = false);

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
