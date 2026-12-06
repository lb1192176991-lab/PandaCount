using System.Text.Json;

namespace PandaCount.Shared;

// Contratti JSON dell'API. Tutti gli importi sono in centesimi interi (long).
// Le date dei movimenti sono DateOnly ("yyyy-MM-dd"), i timestamp sono UTC.

/// <summary>Tipi di movimento ammessi.</summary>
public static class EntryTypes
{
    /// <summary>Spesa: il pagante anticipa il totale, le quote sono quanto deve ciascun membro.</summary>
    public const string Expense = "expense";

    /// <summary>Trasferimento: il pagante dà soldi ai membri indicati nelle quote (es. un rimborso).</summary>
    public const string Transfer = "transfer";

    /// <summary>Entrata: il "pagante" riceve il totale, che spetta ai membri indicati nelle quote.</summary>
    public const string Income = "income";

    public static readonly IReadOnlyList<string> All = [Expense, Transfer, Income];

    public static bool IsValid(string? type) => type is Expense or Transfer or Income;
}

/// <summary>Modalità di divisione accettate in creazione/modifica. In database finiscono sempre gli importi.</summary>
public static class SplitModes
{
    /// <summary>Importi esatti: ogni quota indica <c>AmountCents</c>.</summary>
    public const string Exact = "exact";

    /// <summary>Parti uguali tra i membri elencati; il resto in centesimi va ai primi in ordine di nome.</summary>
    public const string Equal = "equal";

    /// <summary>Quote/pesi: ogni quota indica <c>Weight</c> (intero positivo).</summary>
    public const string Weights = "weights";

    public static bool IsValid(string? mode) => mode is Exact or Equal or Weights;
}

public static class AuditActions
{
    public const string Created = "created";
    public const string Updated = "updated";
    public const string Deleted = "deleted";
    public const string Restored = "restored";
    public const string Imported = "imported";
    public const string TokenRotated = "token_rotated";
}

public static class AuditEntityTypes
{
    public const string Entry = "entry";
    public const string Member = "member";
    public const string Import = "import";
    public const string Group = "group";
}

/// <summary>Nomi degli header HTTP usati dal client.</summary>
public static class PandaCountHeaders
{
    /// <summary>Id del membro scelto in "Chi sei?". Facoltativo, non è un'identità verificata.</summary>
    public const string Member = "X-PandaCount-Member";
}

public sealed record PagedResult<T>(IReadOnlyList<T> Items, int Page, int PageSize, int TotalCount);

public sealed record GroupDto(Guid Id, string Name, string Currency, bool TokenFromEnvironment);

public sealed record MeDto(GroupDto Group, MemberDto? Member);

public sealed record RotateTokenResponse(string AccessToken, string LinkPath);

public sealed record MemberDto(Guid Id, string Name, bool IsArchived, DateTimeOffset CreatedAt);

public sealed record CreateMemberRequest(string Name);

/// <summary>Modifica di un membro: i campi null restano invariati.</summary>
public sealed record UpdateMemberRequest(string? Name, bool? IsArchived);

public sealed record EntryShareDto(Guid MemberId, string MemberName, long AmountCents);

public sealed record EntryDto(
    Guid Id,
    DateOnly Date,
    string Type,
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
public sealed record ShareInput(Guid MemberId, long? AmountCents = null, int? Weight = null);

public sealed record EntryRequest(
    DateOnly Date,
    string Type,
    string Description,
    string? Category,
    Guid PaidById,
    long TotalCents,
    string SplitMode,
    IReadOnlyList<ShareInput> Shares);

public sealed record BalanceDto(Guid MemberId, string MemberName, bool IsArchived, long PaidCents, long OwedCents, long BalanceCents);

public sealed record BalancesResponse(string Currency, IReadOnlyList<BalanceDto> Balances);

public sealed record SettlementDto(Guid FromMemberId, string FromName, Guid ToMemberId, string ToName, long AmountCents);

public sealed record AuditEventDto(
    long Id,
    DateTimeOffset OccurredAt,
    string Actor,
    Guid? ActorMemberId,
    string Action,
    string EntityType,
    string? EntityId,
    JsonElement? Before,
    JsonElement? After);

public sealed record ImportRowError(int Row, string Message);

public sealed record ImportResultDto(
    bool DryRun,
    bool Imported,
    int TotalRows,
    int EntriesToImport,
    int Duplicates,
    IReadOnlyList<string> NewMembers,
    IReadOnlyList<ImportRowError> Errors);
