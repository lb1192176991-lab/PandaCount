using System.Text.Json;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Aggiunge eventi di audit al DbContext corrente: vengono salvati con lo stesso
/// SaveChanges (e quindi nella stessa transazione) della modifica che descrivono.
/// </summary>
public sealed class AuditWriter(PandaCountDbContext db, RequestActor actor, GroupContext group, TimeProvider time)
{
    public static readonly JsonSerializerOptions SnapshotJson = new(JsonSerializerDefaults.Web);

    /// <summary>Evento nel gruppo della richiesta, con l'attore della richiesta.</summary>
    /// <param name="revertsEventId">Per l'azione <c>reverted</c>: id dell'evento annullato.</param>
    /// <param name="batchId">Uguale per tutti gli eventi della stessa operazione (es. un import).</param>
    public AuditEvent Add(AuditAction action, AuditEntityType entityType, string? entityId, object? before, object? after,
        long? revertsEventId = null, Guid? batchId = null) =>
        AddFor(group.GroupId, action, entityType, entityId, before, after, revertsEventId, batchId);

    /// <summary>Evento in un gruppo indicato esplicitamente (amministrazione).</summary>
    public AuditEvent AddFor(Guid groupId, AuditAction action, AuditEntityType entityType, string? entityId, object? before, object? after,
        long? revertsEventId = null, Guid? batchId = null)
    {
        var ev = new AuditEvent
        {
            GroupId = groupId,
            CreatedAt = time.GetUtcNow(),
            Actor = actor.Name,
            ActorMemberId = actor.MemberId,
            ActorVerified = actor.Verified,
            Action = action,
            EntityType = entityType,
            EntityId = entityId,
            Before = before is null ? null : JsonSerializer.Serialize(before, SnapshotJson),
            After = after is null ? null : JsonSerializer.Serialize(after, SnapshotJson),
            RevertsEventId = revertsEventId,
            BatchId = batchId,
        };
        db.AuditEvents.Add(ev);
        return ev;
    }

    public static AuditEventDto ToDto(AuditEvent e) => new(
        e.Id,
        e.CreatedAt,
        e.Actor,
        e.ActorMemberId,
        e.Action,
        e.EntityType,
        e.EntityId,
        Parse(e.Before),
        Parse(e.After),
        e.ActorVerified,
        e.RevertsEventId,
        e.BatchId);

    private static JsonElement? Parse(string? json) =>
        json is null ? null : JsonDocument.Parse(json).RootElement.Clone();
}
