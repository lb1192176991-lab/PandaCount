using Microsoft.AspNetCore.Http.HttpResults;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Membri del gruppo (token del link).</summary>
public static class MemberEndpoints
{
    public static void MapMembers(this RouteGroupBuilder g)
    {
        g.MapGet("/", (MemberService s, CancellationToken ct, bool includeArchived = true) => s.ListAsync(includeArchived, ct))
            .WithName("ListMembers")
            .WithSummary("Elenco dei membri, ordinati per nome.");

        g.MapGet("/{id:guid}", (Guid id, MemberService s, CancellationToken ct) => s.GetAsync(id, ct))
            .WithName("GetMember")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Created<MemberDto>> (CreateMemberRequest req, MemberService s, CancellationToken ct) =>
            {
                var m = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/members/{m.Id}", m);
            })
            .WithName("CreateMember")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapPut("/{id:guid}", (Guid id, UpdateMemberRequest req, MemberService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("UpdateMember")
            .WithSummary("Rinomina, archivia e/o cambia i dati di pagamento di un membro (i campi null restano invariati). Un membro protetto lo modifica solo chi ne ha la chiave (403).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, MemberService s, CancellationToken ct) =>
            {
                await s.DeleteAsync(id, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteMember")
            .WithSummary("Cancella un membro senza movimenti; con movimenti risponde 409 (va archiviato). Un membro protetto lo elimina solo chi ne ha la chiave (403).")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);
    }
}
