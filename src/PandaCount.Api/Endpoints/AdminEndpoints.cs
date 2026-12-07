using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Mvc;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Amministrazione dei gruppi e dei loro membri (<c>/api/admin/groups</c>, Admin__Token).</summary>
public static class AdminEndpoints
{
    public static void MapAdminGroups(this RouteGroupBuilder g)
    {
        g.MapGet("/", (AdminService s, CancellationToken ct) => s.ListAsync(ct))
            .WithName("AdminListGroups")
            .WithSummary("Elenco dei gruppi con numero di membri e movimenti e ultima attività.")
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/", async Task<Created<CreatedGroupDto>> (CreateGroupRequest req, AdminService s, CancellationToken ct) =>
            {
                var created = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/admin/groups/{created.Group.Id}", created);
            })
            .WithName("AdminCreateGroup")
            .WithSummary("Crea un gruppo e restituisce il suo link. Il token in chiaro compare solo in questa risposta.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPut("/{id:guid}", (Guid id, UpdateGroupRequest req, AdminService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("AdminUpdateGroup")
            .WithSummary("Rinomina e/o archivia un gruppo (archiviato = sola lettura), o ne corregge la valuta (gli importi non vengono convertiti).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/{id:guid}/rotate-token", (Guid id, AdminService s, CancellationToken ct) => s.RotateTokenAsync(id, ct))
            .WithName("AdminRotateGroupToken")
            .WithSummary("Genera un nuovo link; quello vecchio smette subito di funzionare. Le chiavi dei dispositivi restano, i link personali non usati decadono.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, [FromBody] DeleteGroupRequest req, AdminService s, CancellationToken ct) =>
            {
                await s.DeleteAsync(id, req, ct);
                return TypedResults.NoContent();
            })
            .WithName("AdminDeleteGroup")
            .WithSummary("Cancella il gruppo con tutti i dati. Nel corpo va ripetuto il nome esatto del gruppo.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }

    public static void MapAdminMembers(this RouteGroupBuilder g)
    {
        g.MapGet("/{id:guid}/members", (Guid id, MemberKeyService s, CancellationToken ct) => s.AdminListMembersAsync(id, ct))
            .WithName("AdminListGroupMembers")
            .WithSummary("Membri di un gruppo con il numero di dispositivi che ne proteggono il nome.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapDelete("/{id:guid}/members/{memberId:guid}/keys", async Task<NoContent> (Guid id, Guid memberId, MemberKeyService s, CancellationToken ct) =>
            {
                await s.AdminResetAsync(id, memberId, ct);
                return TypedResults.NoContent();
            })
            .WithName("AdminResetMemberKeys")
            .WithSummary("Azzera le chiavi di un membro: il nome torna non protetto e i dispositivi che lo usavano tornano a \"Chi sei?\".")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }
}
