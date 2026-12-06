using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Amministrazione dei gruppi (protetta da Admin__Token). È l'unico punto che lavora
/// fuori dal filtro per gruppo, sempre in modo esplicito (IgnoreQueryFilters).
/// </summary>
public sealed class AdminService(
    PandaCountDbContext db,
    AuditWriter audit,
    TimeProvider time,
    ILogger<AdminService> logger)
{
    public const int MaxGroupNameLength = 100;

    public async Task<IReadOnlyList<AdminGroupDto>> ListAsync(CancellationToken ct)
    {
        var groups = await db.Groups.AsNoTracking().OrderBy(g => g.CreatedAt).ToListAsync(ct);
        var members = await db.Members.IgnoreQueryFilters().GroupBy(m => m.GroupId)
            .Select(x => new { x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Key, x => x.Count, ct);
        var entries = await db.Entries.IgnoreQueryFilters().Where(e => e.DeletedAt == null).GroupBy(e => e.GroupId)
            .Select(x => new { x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Key, x => x.Count, ct);
        var activity = await db.AuditEvents.IgnoreQueryFilters().GroupBy(a => a.GroupId)
            .Select(x => new { x.Key, Last = x.Max(a => a.CreatedAt) }).ToDictionaryAsync(x => x.Key, x => x.Last, ct);

        return groups.Select(g => ToDto(g,
                members.GetValueOrDefault(g.Id),
                entries.GetValueOrDefault(g.Id),
                activity.TryGetValue(g.Id, out var last) ? last : null))
            .ToList();
    }

    public async Task<CreatedGroupDto> CreateAsync(CreateGroupRequest req, CancellationToken ct)
    {
        var name = ValidateName(req.Name);
        var currency = ValidateCurrency(req.Currency);
        var token = Secrets.GenerateToken();
        var now = time.GetUtcNow();
        var group = new Group
        {
            Id = Guid.CreateVersion7(),
            Name = name,
            Currency = currency,
            AccessTokenHash = Secrets.Hash(token),
            TokenRotatedAt = now,
            CreatedAt = now,
        };
        db.Groups.Add(group);
        var dto = ToDto(group, 0, 0, now);
        audit.AddFor(group.Id, AuditAction.Created, AuditEntityType.Group, group.Id.ToString(), null, Snapshot(group));
        await db.SaveChangesAsync(ct);
        logger.LogInformation("Amministrazione: creato il gruppo {GroupId} \"{GroupName}\".", group.Id, group.Name);
        return new CreatedGroupDto(dto, Link(token));
    }

    public async Task<GroupLinkDto> RotateTokenAsync(Guid id, CancellationToken ct)
    {
        // Una sola transazione: o cambia il link e decadono i link personali, o non succede nulla.
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        var group = await LoadAsync(id, ct);
        var token = Secrets.GenerateToken();
        group.AccessTokenHash = Secrets.Hash(token);
        group.TokenRotatedAt = time.GetUtcNow();
        // Nello storico finisce solo il fatto, mai il token né il suo hash.
        audit.AddFor(group.Id, AuditAction.TokenRotated, AuditEntityType.Group, group.Id.ToString(), null, null);
        await db.SaveChangesAsync(ct);
        // I link personali non ancora usati contenevano il link vecchio: non servono più. Le chiavi dei dispositivi
        // restano: chi apre il link nuovo su un dispositivo già protetto ritrova il proprio nome.
        await db.MemberKeys.IgnoreQueryFilters().Where(k => k.GroupId == id && k.Kind == MemberKeyKind.Link).ExecuteDeleteAsync(ct);
        await tx.CommitAsync(ct);
        logger.LogInformation("Amministrazione: rigenerato il link del gruppo {GroupId}.", group.Id);
        return Link(token);
    }

    public async Task<AdminGroupDto> UpdateAsync(Guid id, UpdateGroupRequest req, CancellationToken ct)
    {
        var group = await LoadAsync(id, ct);
        var before = Snapshot(group);
        if (req.Name is not null) group.Name = ValidateName(req.Name);
        if (req.Currency is not null)
        {
            if (string.IsNullOrWhiteSpace(req.Currency))
                throw ApiProblemException.Validation("currency", "La valuta deve essere un codice ISO 4217 di tre lettere (es. EUR).");
            var currency = ValidateCurrency(req.Currency);
            // Corregge solo l'etichetta: gli importi non si convertono. Un movimento in valuta estera non può
            // avere come valuta originale quella del gruppo.
            if (currency != group.Currency
                && await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.GroupId == id && e.OriginalCurrency == currency, ct))
                throw ApiProblemException.Conflict(
                    $"Nel gruppo ci sono movimenti inseriti in {currency} come valuta estera: la valuta del gruppo non può diventare {currency}.");
            group.Currency = currency;
        }
        if (req.IsArchived is { } archived)
            group.ArchivedAt = archived ? group.ArchivedAt ?? time.GetUtcNow() : null;
        var after = Snapshot(group);
        if (before != after)
        {
            audit.AddFor(group.Id, AuditAction.Updated, AuditEntityType.Group, group.Id.ToString(), before, after);
            await db.SaveChangesAsync(ct);
            logger.LogInformation("Amministrazione: modificato il gruppo {GroupId} (nome \"{GroupName}\", valuta {Currency}, archiviato {Archived}).",
                group.Id, group.Name, group.Currency, group.ArchivedAt is not null);
        }
        return (await ListAsync(ct)).First(g => g.Id == id);
    }

    /// <summary>
    /// Cancella il gruppo e tutti i suoi dati, storico compreso. È l'unica operazione che può togliere
    /// righe da audit_events: il trigger lo consente solo con <c>pandacount.group_delete = on</c>
    /// impostato in questa transazione.
    /// </summary>
    public async Task DeleteAsync(Guid id, DeleteGroupRequest req, CancellationToken ct)
    {
        var group = await LoadAsync(id, ct);
        if (!string.Equals(req.ConfirmName?.Trim(), group.Name, StringComparison.Ordinal))
            throw ApiProblemException.Validation("confirmName", "Per confermare scrivi esattamente il nome del gruppo.");

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await db.Database.ExecuteSqlRawAsync("SET LOCAL pandacount.group_delete = 'on'", ct);
        await db.AuditEvents.IgnoreQueryFilters().Where(a => a.GroupId == id).ExecuteDeleteAsync(ct);
        await db.EntryShares.IgnoreQueryFilters().Where(s => s.Entry!.GroupId == id).ExecuteDeleteAsync(ct);
        await db.Entries.IgnoreQueryFilters().Where(e => e.GroupId == id).ExecuteDeleteAsync(ct);
        await db.MemberKeys.IgnoreQueryFilters().Where(k => k.GroupId == id).ExecuteDeleteAsync(ct);
        await db.Members.IgnoreQueryFilters().Where(m => m.GroupId == id).ExecuteDeleteAsync(ct);
        await db.Groups.Where(g => g.Id == id).ExecuteDeleteAsync(ct);
        await tx.CommitAsync(ct);
        logger.LogInformation("Amministrazione: cancellato il gruppo {GroupId} \"{GroupName}\" con tutti i dati.", id, group.Name);
    }

    private async Task<Group> LoadAsync(Guid id, CancellationToken ct) =>
        await db.Groups.FirstOrDefaultAsync(g => g.Id == id, ct) ?? throw ApiProblemException.NotFound("Gruppo");

    private static GroupLinkDto Link(string token) => new(token, "/g#" + token);

    private static GroupSnapshot Snapshot(Group g) => new GroupSnapshot(g.Id, g.Name, g.Currency, g.ArchivedAt is not null);

    private sealed record GroupSnapshot(Guid Id, string Name, string Currency, bool IsArchived);

    private static AdminGroupDto ToDto(Group g, int members, int entries, DateTimeOffset? lastActivity) =>
        new(g.Id, g.Name, g.Currency, g.ArchivedAt is not null, g.CreatedAt, g.TokenRotatedAt, members, entries, lastActivity);

    private static string ValidateName(string? name)
    {
        var trimmed = name?.Trim() ?? "";
        if (trimmed.Length == 0) throw ApiProblemException.Validation("name", "Il nome del gruppo è obbligatorio.");
        if (trimmed.Length > MaxGroupNameLength)
            throw ApiProblemException.Validation("name", $"Il nome può avere al massimo {MaxGroupNameLength} caratteri.");
        if (!Limits.IsCleanText(trimmed))
            throw ApiProblemException.Validation("name", "Il nome contiene caratteri non ammessi.");
        return trimmed;
    }

    private static string ValidateCurrency(string? currency)
    {
        var c = string.IsNullOrWhiteSpace(currency) ? "EUR" : currency.Trim().ToUpperInvariant();
        if (c.Length != 3 || !c.All(char.IsAsciiLetterUpper))
            throw ApiProblemException.Validation("currency", "La valuta deve essere un codice ISO 4217 di tre lettere (es. EUR).");
        return c;
    }
}
