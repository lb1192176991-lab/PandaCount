using System.Text.Json;

namespace PandaCount.Shared;

// Backup completo di un gruppo (amministrazione): GET /api/admin/groups/{id}/backup e POST /api/admin/groups/restore.
// Il file non contiene mai il token del gruppo né il suo hash: il ripristino crea sempre un link nuovo.

/// <summary>Identificazione del formato del file di backup.</summary>
public static class BackupFormat
{
    /// <summary>Valore del campo <c>format</c>.</summary>
    public const string Name = "pandacount-backup";

    /// <summary>Versione del formato scritta e letta da questa versione di PandaCount.</summary>
    public const int Version = 1;
}

/// <summary>Valori di <c>code</c> nei ProblemDetails del ripristino.</summary>
public static class BackupProblemCodes
{
    /// <summary>409: in questa istanza esiste già un gruppo con l'id del backup. Si può ripristinare come copia (<c>newIds=true</c>).</summary>
    public const string GroupExists = "backup_group_exists";

    /// <summary>409: membri, movimenti o chiavi del backup esistono già in questa istanza (in un altro gruppo). Si può ripristinare come copia.</summary>
    public const string IdsInUse = "backup_ids_in_use";
}

/// <summary>
/// File di backup di un gruppo: tutto quello che serve a ricrearlo altrove, tranne il link d'accesso.
/// Gli importi sono centesimi interi, i timestamp UTC, le date dei movimenti <c>yyyy-MM-dd</c>.
/// </summary>
public sealed record GroupBackupDto(
    string Format,
    int FormatVersion,
    DateTimeOffset ExportedAt,
    BackupGroupDto Group,
    IReadOnlyList<BackupMemberDto> Members,
    IReadOnlyList<BackupMemberKeyDto> MemberKeys,
    IReadOnlyList<BackupEntryDto> Entries,
    IReadOnlyList<BackupAuditEventDto> AuditEvents);

public sealed record BackupGroupDto(Guid Id, string Name, string Currency, DateTimeOffset CreatedAt, DateTimeOffset? ArchivedAt);

/// <summary>Membro. <c>Payment</c> manca nei backup fatti prima dei dati di pagamento: in quel caso il membro non ne ha.</summary>
public sealed record BackupMemberDto(Guid Id, string Name, DateTimeOffset CreatedAt, DateTimeOffset? ArchivedAt, MemberPaymentDto? Payment = null);

/// <summary>
/// Chiave di dispositivo di un nome protetto. <c>KeyHash</c> è l'hash SHA-256 della chiave in base64 (32 byte):
/// la chiave in chiaro esiste solo sul dispositivo. Le chiavi dei link personali non entrano nel backup.
/// </summary>
public sealed record BackupMemberKeyDto(Guid Id, Guid MemberId, string KeyHash, string? Label, DateTimeOffset CreatedAt, DateTimeOffset? LastUsedAt);

/// <summary>Quota di un movimento; <c>OriginalAmountCents</c> solo per i movimenti in valuta estera.</summary>
public sealed record BackupShareDto(Guid MemberId, long AmountCents, long? OriginalAmountCents);

/// <summary>Movimento, anche eliminato (<c>DeletedAt</c>), con versione e campi della valuta originale.</summary>
public sealed record BackupEntryDto(
    Guid Id,
    DateOnly Date,
    EntryType Type,
    string Description,
    string? Category,
    Guid PaidById,
    long TotalCents,
    string? OriginalCurrency,
    long? OriginalTotalCents,
    decimal? ExchangeRate,
    int Version,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? DeletedAt,
    IReadOnlyList<BackupShareDto> Shares);

/// <summary>
/// Evento dello storico. <c>Id</c> vale solo dentro il file (serve a <c>RevertsEventId</c>): il ripristino
/// assegna id nuovi, nello stesso ordine.
/// </summary>
public sealed record BackupAuditEventDto(
    long Id,
    DateTimeOffset CreatedAt,
    string Actor,
    Guid? ActorMemberId,
    bool ActorVerified,
    AuditAction Action,
    AuditEntityType EntityType,
    string? EntityId,
    JsonElement? Before,
    JsonElement? After,
    long? RevertsEventId,
    Guid? BatchId);

/// <summary>
/// Esito del ripristino: il gruppo creato, il suo link nuovo (il token in chiaro compare solo qui) e quanto è stato
/// ripristinato. <c>NewIds</c>: il gruppo è una copia con id rigenerati (le chiavi dei nomi protetti non si ripristinano).
/// </summary>
public sealed record RestoreGroupResultDto(
    AdminGroupDto Group,
    GroupLinkDto Link,
    bool NewIds,
    int Members,
    int Entries,
    int AuditEvents,
    int MemberKeys);
