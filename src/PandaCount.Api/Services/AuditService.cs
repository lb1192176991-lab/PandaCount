using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public sealed class AuditFilter
{
    /// <summary>entry, member, import o group.</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "entityType")]
    public string? EntityType { get; set; }
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "entityId")]
    public string? EntityId { get; set; }

    /// <summary>Nome dell'attore (uguaglianza esatta).</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "actor")]
    public string? Actor { get; set; }

    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "actorMemberId")]
    public Guid? ActorMemberId { get; set; }
    /// <summary>created, updated, deleted, restored, imported, tokenRotated, memberKeyAdded, memberKeyRemoved, memberKeysReset o reverted.</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "action")]
    public string? Action { get; set; }

    /// <summary>Eventi da questo istante (incluso).</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "from")]
    public DateTimeOffset? From { get; set; }

    /// <summary>Eventi fino a questo istante (escluso).</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "to")]
    public DateTimeOffset? To { get; set; }
}

/// <summary>Lettura dello storico modifiche. Non esistono operazioni di modifica o cancellazione.</summary>
public sealed class AuditService(PandaCountDbContext db, GroupContext group)
{
    public IQueryable<AuditEvent> Query(AuditFilter f) => Query(f, db.AuditEvents, group.GroupId);

    /// <summary>Storico di un gruppo indicato esplicitamente (amministrazione), con gli stessi filtri.</summary>
    public async Task<PagedResult<AuditEventDto>> ListForGroupAsync(Guid groupId, AuditFilter f, int page, int pageSize, CancellationToken ct)
    {
        if (!await db.Groups.AnyAsync(g => g.Id == groupId, ct)) throw ApiProblemException.NotFound("Gruppo");
        return await PageAsync(Query(f, db.AuditEvents.IgnoreQueryFilters(), groupId), page, pageSize, ct);
    }

    private static IQueryable<AuditEvent> Query(AuditFilter f, IQueryable<AuditEvent> source, Guid groupId)
    {
        var filterErrors = new ValidationErrors();
        if (!Limits.IsCleanText(f.EntityId)) filterErrors.Add("entityId", "Il valore contiene caratteri non ammessi.");
        if (!Limits.IsCleanText(f.Actor)) filterErrors.Add("actor", "Il valore contiene caratteri non ammessi.");
        filterErrors.ThrowIfAny();

        var q = source.AsNoTracking().Where(a => a.GroupId == groupId);
        if (QueryEnums.Parse<AuditEntityType>(f.EntityType, "entityType") is { } t) q = q.Where(a => a.EntityType == t);
        if (!string.IsNullOrWhiteSpace(f.EntityId)) q = q.Where(a => a.EntityId == f.EntityId);
        if (!string.IsNullOrWhiteSpace(f.Actor)) q = q.Where(a => a.Actor == f.Actor);
        if (f.ActorMemberId is { } mid) q = q.Where(a => a.ActorMemberId == mid);
        if (QueryEnums.Parse<AuditAction>(f.Action, "action") is { } action) q = q.Where(a => a.Action == action);
        if (f.From is { } from) q = q.Where(a => a.CreatedAt >= from.ToUniversalTime());
        if (f.To is { } to) q = q.Where(a => a.CreatedAt < to.ToUniversalTime());
        return q.OrderByDescending(a => a.Id);
    }

    public Task<PagedResult<AuditEventDto>> ListAsync(AuditFilter f, int page, int pageSize, CancellationToken ct) =>
        PageAsync(Query(f), page, pageSize, ct);

    private static async Task<PagedResult<AuditEventDto>> PageAsync(IQueryable<AuditEvent> q, int page, int pageSize, CancellationToken ct)
    {
        (page, pageSize) = Paging.Clamp(page, pageSize, EntryService.MaxPageSize);
        var total = await q.CountAsync(ct);
        var items = await q.Skip((page - 1) * pageSize).Take(pageSize).ToListAsync(ct);
        return new PagedResult<AuditEventDto>(items.Select(AuditWriter.ToDto).ToList(), page, pageSize, total);
    }
}
