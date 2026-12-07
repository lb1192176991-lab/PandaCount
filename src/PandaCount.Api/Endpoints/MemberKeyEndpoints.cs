using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Mvc;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Chiavi dei nomi protetti di un membro (token del link).</summary>
public static class MemberKeyEndpoints
{
    public static void MapMemberKeys(this RouteGroupBuilder g)
    {
        g.MapGet("/", (Guid id, MemberKeyService s, CancellationToken ct) => s.ListAsync(id, ct))
            .WithName("ListMemberKeys")
            .WithSummary("Chiavi del membro (dispositivi e link personali non usati), senza valori. Solo con una chiave valida di quel membro; vuoto se il nome non è protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Results<Created<MemberKeyDto>, Ok<MemberKeyDto>>> (
                Guid id,
                RegisterMemberKeyRequest req,
                [FromHeader(Name = PandaCountHeaders.NewMemberKey)] string? newKey,
                [FromHeader(Name = PandaCountHeaders.MemberKey)] string? memberKey,
                HttpContext http,
                MemberKeyService s,
                CancellationToken ct) =>
            {
                var (key, created) = await s.RegisterAsync(id, req, newKey, memberKey, http, ct);
                return created ? TypedResults.Created($"/api/members/{id}/keys/{key.Id}", key) : TypedResults.Ok(key);
            })
            .WithName("RegisterMemberKey")
            .WithSummary("Registra una chiave per il membro: protegge il nome, aggiunge un dispositivo o crea un link personale.")
            .WithDescription("La chiave nuova (43 caratteri base64url, 256 bit generati dal dispositivo) va nell'header X-PandaCount-New-Member-Key: " +
                             "il server ne salva solo l'hash SHA-256. La prima chiave di un nome la registra chiunque abbia il link del gruppo. " +
                             "Se il nome è già protetto serve una sua chiave valida (X-PandaCount-Member + X-PandaCount-Member-Key), oppure, " +
                             "senza X-PandaCount-Member, la chiave di un link personale in X-PandaCount-Member-Key: vale una volta sola e viene " +
                             "sostituita dalla chiave nuova. kind \"link\" crea la chiave di un link personale (scade dopo 7 giorni). " +
                             "200 se la stessa chiave era già registrata (richiesta ripetuta).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{keyId:guid}", async Task<NoContent> (Guid id, Guid keyId, MemberKeyService s, CancellationToken ct) =>
            {
                await s.RemoveAsync(id, keyId, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteMemberKey")
            .WithSummary("Il membro toglie una sua chiave (serve una sua chiave valida). Tolto l'ultimo dispositivo, il nome non è più protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound);
    }
}
