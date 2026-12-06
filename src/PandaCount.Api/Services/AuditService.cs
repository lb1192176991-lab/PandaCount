using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public sealed class AuditFilter
{
    public AuditEntityType? EntityType { get; set; }
    public string? EntityId { get; set; }

    /// <summary>Nome dell'attore (uguaglianza esatta).</summary>
    public string? Actor { get; set; }

    public Guid? ActorMemberId { get; set; }
    public AuditAction? Action { get; set; }

    /// <summary>Eventi da questo istante (incluso).</summary>
    public DateTimeOffset? From { get; set; }

    /// <summary>Eventi fino a questo istante (escluso).</summary>
    public DateTimeOffset? To { get; set; }
}

/// <summary>Lettura dello storico modifiche. Non esistono operazioni di modifica o cancellazione.</summary>
public sealed class AuditService(PandaCountDbContext db, GroupState group)
{
    public IQueryable<AuditEvent> Query(AuditFilter f)
    {
        var q = db.AuditEvents.AsNoTracking().Where(a => a.GroupId == group.GroupId);
        if (f.EntityType is { } t) q = q.Where(a => a.EntityType == t);
        if (!string.IsNullOrWhiteSpace(f.EntityId)) q = q.Where(a => a.EntityId == f.EntityId);
        if (!string.IsNullOrWhiteSpace(f.Actor)) q = q.Where(a => a.Actor == f.Actor);
        if (f.ActorMemberId is { } mid) q = q.Where(a => a.ActorMemberId == mid);
        if (f.Action is { } action) q = q.Where(a => a.Action == action);
        if (f.From is { } from) q = q.Where(a => a.OccurredAt >= from.ToUniversalTime());
        if (f.To is { } to) q = q.Where(a => a.OccurredAt < to.ToUniversalTime());
        return q.OrderByDescending(a => a.Id);
    }

    public async Task<PagedResult<AuditEventDto>> ListAsync(AuditFilter f, int page, int pageSize, CancellationToken ct)
    {
        page = Math.Max(1, page);
        pageSize = Math.Clamp(pageSize, 1, EntryService.MaxPageSize);
        var q = Query(f);
        var total = await q.CountAsync(ct);
        var items = await q.Skip((page - 1) * pageSize).Take(pageSize).ToListAsync(ct);
        return new PagedResult<AuditEventDto>(items.Select(AuditWriter.ToDto).ToList(), page, pageSize, total);
    }
}
