using System.Data;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Backup completo di un gruppo (amministrazione) e limiti del file di backup. Il ripristino è in
/// <see cref="RestoreService"/>, la lettura e la validazione del file in <see cref="BackupParser"/>.
/// </summary>
public sealed class BackupService(
    PandaCountDbContext db,
    TimeProvider time,
    ILogger<BackupService> logger)
{
    // Limiti del file di backup: li applicano RestoreService e BackupParser.

    /// <summary>Dimensione massima del file di ripristino (25 MB).</summary>
    public const long MaxFileBytes = 25 * 1024 * 1024;

    public const int MaxMembers = 5_000;
    public const int MaxMemberKeys = 20_000;
    public const int MaxEntries = 100_000;
    public const int MaxAuditEvents = 500_000;

    /// <summary>Oltre questo numero di errori la validazione si ferma: il file è palesemente sbagliato.</summary>
    public const int MaxErrors = 30;

    /// <summary>
    /// Tutto il gruppo in un oggetto solo. Non contiene il token del gruppo né il suo hash, né le chiavi dei link
    /// personali: delle chiavi di dispositivo c'è solo l'hash.
    /// </summary>
    public async Task<GroupBackupDto> BackupAsync(Guid id, CancellationToken ct)
    {
        // Una sola fotografia coerente: le letture vedono tutte lo stesso istante.
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);

        var group = await db.Groups.AsNoTracking().FirstOrDefaultAsync(g => g.Id == id, ct)
                    ?? throw ApiProblemException.NotFound("Gruppo");
        var members = await db.Members.IgnoreQueryFilters().AsNoTracking()
            .Where(m => m.GroupId == id).OrderBy(m => m.CreatedAt).ThenBy(m => m.Id).ToListAsync(ct);
        var keys = await db.MemberKeys.IgnoreQueryFilters().AsNoTracking()
            .Where(k => k.GroupId == id && k.Kind == MemberKeyKind.Device).OrderBy(k => k.CreatedAt).ThenBy(k => k.Id).ToListAsync(ct);
        var entries = await db.Entries.IgnoreQueryFilters().AsNoTracking().Include(e => e.Shares)
            .Where(e => e.GroupId == id).OrderBy(e => e.CreatedAt).ThenBy(e => e.Id).ToListAsync(ct);
        var events = await db.AuditEvents.IgnoreQueryFilters().AsNoTracking()
            .Where(a => a.GroupId == id).OrderBy(a => a.Id).ToListAsync(ct);
        await tx.CommitAsync(ct);

        logger.LogInformation(
            "Amministrazione: backup del gruppo {GroupId} ({Members} membri, {Entries} movimenti, {Events} eventi, {Keys} chiavi).",
            id, members.Count, entries.Count, events.Count, keys.Count);

        return new GroupBackupDto(
            BackupFormat.Name,
            BackupFormat.Version,
            time.GetUtcNow(),
            new BackupGroupDto(group.Id, group.Name, group.Currency, group.CreatedAt, group.ArchivedAt),
            members.Select(m => new BackupMemberDto(m.Id, m.Name, m.CreatedAt, m.ArchivedAt, Mapping.PaymentOf(m))).ToList(),
            keys.Select(k => new BackupMemberKeyDto(k.Id, k.MemberId, Convert.ToBase64String(k.KeyHash), k.Label, k.CreatedAt, k.LastUsedAt)).ToList(),
            entries.Select(e => new BackupEntryDto(
                e.Id, e.Date, e.Type, e.Description, e.Category, e.PaidById, e.TotalCents,
                e.OriginalCurrency, e.OriginalTotalCents, Money.NormalizeRate(e.ExchangeRate),
                e.Version, e.CreatedAt, e.UpdatedAt, e.DeletedAt,
                e.Shares.OrderBy(s => s.MemberId).Select(s => new BackupShareDto(s.MemberId, s.AmountCents, s.OriginalAmountCents)).ToList())).ToList(),
            events.Select(a => new BackupAuditEventDto(
                a.Id, a.CreatedAt, a.Actor, a.ActorMemberId, a.ActorVerified, a.Action, a.EntityType, a.EntityId,
                AuditSnapshots.ParseElement(a.Before), AuditSnapshots.ParseElement(a.After), a.RevertsEventId, a.BatchId)).ToList());
    }

    public static byte[] Serialize(GroupBackupDto backup) => JsonSerializer.SerializeToUtf8Bytes(backup, AuditWriter.SnapshotJson);
}
