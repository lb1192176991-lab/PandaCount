using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Storico delle modifiche e annullamento: per evento (gruppo e amministrazione) e «riporta il gruppo a una data».</summary>
public static class AuditEndpoints
{
    public static void MapAudit(this RouteGroupBuilder g)
    {
        g.MapGet("/", ([AsParameters] AuditFilter filter, AuditService s, CancellationToken ct, int page = 1, int pageSize = 50) =>
                s.ListAsync(filter, page, pageSize, ct))
            .WithName("ListAuditEvents")
            .WithSummary("Storico delle modifiche, dal più recente.");
    }

    /// <summary>Annullamento di una modifica dallo storico del gruppo (gruppo <c>/api/audit</c>).</summary>
    public static void MapAuditRevert(this RouteGroupBuilder g)
    {
        g.MapPost("/{eventId:long}/revert", (long eventId, RevertService s, CancellationToken ct) => s.RevertAsync(eventId, ct))
            .WithName("RevertAuditEvent")
            .WithSummary("Annulla una modifica: riporta il movimento, il membro o l'import a com'era prima di quell'evento.")
            .WithDescription("Lo storico resta append-only: l'annullamento è una modifica nuova, registrata con azione reverted e " +
                             "revertsEventId. Movimento: torna allo snapshot before dell'evento (creato o importato: eliminazione logica), " +
                             "anche se ci sono modifiche successive. Membro: nome e archiviazione di prima; creato: eliminato se senza " +
                             "movimenti; eliminato: ricreato con lo stesso id. Import (solo con batchId): elimina i movimenti del batch " +
                             "non modificati dopo e i membri che aveva creato rimasti senza movimenti. 409 se non c'è nulla da annullare, " +
                             "se l'evento non è annullabile (gruppo, link, chiavi, import senza batchId) o se lo stato di prima non è più " +
                             "applicabile (membri che non esistono più, nome occupato). 403 per i membri con il nome protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);
    }

    /// <summary>Storico e annullamenti dall'amministrazione (gruppo <c>/api/admin/groups</c>).</summary>
    public static void MapAdminAudit(this RouteGroupBuilder g)
    {
        g.MapGet("/{id:guid}/audit", (Guid id, [AsParameters] AuditFilter filter, AuditService s, CancellationToken ct, int page = 1, int pageSize = 50) =>
                s.ListForGroupAsync(id, filter, page, pageSize, ct))
            .WithName("AdminListGroupAuditEvents")
            .WithSummary("Storico di un gruppo, dal più recente, con gli stessi filtri di GET /api/audit.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/{id:guid}/audit/{eventId:long}/revert", (Guid id, long eventId, RevertService s, CancellationToken ct) =>
                s.AdminRevertAsync(id, eventId, ct))
            .WithName("AdminRevertAuditEvent")
            .WithSummary("Annulla una modifica come POST /api/audit/{eventId}/revert, con attore admin: senza i vincoli dei nomi protetti, anche in un gruppo archiviato, e in più per rinomina, valuta e archiviazione del gruppo.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/{id:guid}/revert-to", (Guid id, RevertToRequest req, RevertToDateService s, CancellationToken ct) =>
                s.AdminRevertToAsync(id, req, ct))
            .WithName("AdminRevertGroupTo")
            .WithSummary("Riporta movimenti e membri del gruppo allo stato che avevano in un istante. Con dryRun=true non salva nulla e restituisce l'anteprima.")
            .WithDescription("Per ogni movimento o membro con eventi successivi all'istante: torna allo snapshot before del primo evento " +
                             "successivo; se è stato creato dopo, viene eliminato (i membri con movimenti si archiviano). Una sola " +
                             "transazione; la risposta è il riepilogo, con quello che è stato saltato e perché. Nome, valuta e " +
                             "archiviazione del gruppo, link e nomi protetti non cambiano.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }
}
