using Microsoft.AspNetCore.Http.HttpResults;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>
/// Endpoint delle passkey: <c>/api/passkeys/*</c> (token del link) e reset dall'amministrazione.
/// Le cerimonie hanno un limite di richieste dedicato (<see cref="PasskeySetup.RateLimitPolicy"/>).
/// </summary>
public static class PasskeyEndpoints
{
    /// <param name="g">Gruppo <c>/api/passkeys</c>, dentro quello degli endpoint con il token del link.</param>
    public static void MapPasskeys(RouteGroupBuilder g)
    {
        g.MapGet("/", (PasskeyService s, CancellationToken ct) => s.GetStateAsync(ct))
            .WithName("GetPasskeyState")
            .WithSummary("Stato delle passkey: funzione attiva o no, membri protetti, membro verificato in questo browser e sue passkey.");

        var ceremonies = g.MapGroup("").RequireRateLimiting(PasskeySetup.RateLimitPolicy)
            .ProducesProblem(StatusCodes.Status403Forbidden);

        ceremonies.MapPost("/register/options", (PasskeyMemberRequest req, PasskeyService s, CancellationToken ct) => s.BeginRegistrationAsync(req, ct))
            .WithName("BeginPasskeyRegistration")
            .WithSummary("Opzioni per registrare una passkey per un membro (PublicKeyCredential.parseCreationOptionsFromJSON).")
            .WithDescription("La prima passkey di un membro la registra chiunque abbia il link; per aggiungerne altre serve la sessione verificata " +
                             "di quel membro (403 senza). 409 se le passkey non sono configurate sul server o il membro è archiviato.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        ceremonies.MapPost("/register", async Task<Created<PasskeyDto>> (PasskeyRegisterRequest req, PasskeyService s, CancellationToken ct) =>
            {
                var created = await s.FinishRegistrationAsync(req, ct);
                return TypedResults.Created($"/api/passkeys/{created.Id}", created);
            })
            .WithName("FinishPasskeyRegistration")
            .WithSummary("Conclude la registrazione e apre la sessione verificata (cookie HttpOnly). La challenge vale una volta sola.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        ceremonies.MapPost("/login/options", (PasskeyMemberRequest req, PasskeyService s, CancellationToken ct) => s.BeginLoginAsync(req, ct))
            .WithName("BeginPasskeyLogin")
            .WithSummary("Opzioni per verificare la passkey di un membro protetto (PublicKeyCredential.parseRequestOptionsFromJSON).")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        ceremonies.MapPost("/login", (PasskeyLoginRequest req, PasskeyService s, CancellationToken ct) => s.FinishLoginAsync(req, ct))
            .WithName("FinishPasskeyLogin")
            .WithSummary("Verifica la passkey e apre la sessione verificata (cookie HttpOnly). La challenge vale una volta sola.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status409Conflict);

        ceremonies.MapPost("/logout", async Task<NoContent> (PasskeyService s, CancellationToken ct) =>
            {
                await s.LogoutAsync(ct);
                return TypedResults.NoContent();
            })
            .WithName("PasskeyLogout")
            .WithSummary("Chiude la sessione verificata di questo browser.");

        ceremonies.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, PasskeyService s, CancellationToken ct) =>
            {
                await s.RemoveAsync(id, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeletePasskey")
            .WithSummary("Il membro verificato rimuove una sua passkey. Tolta l'ultima, il nome non è più protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound);
    }

    /// <param name="g">Gruppo <c>/api/admin/groups</c>.</param>
    public static void MapAdminPasskeys(RouteGroupBuilder g)
    {
        g.MapGet("/{id:guid}/members", (Guid id, PasskeyService s, CancellationToken ct) => s.AdminListMembersAsync(id, ct))
            .WithName("AdminListGroupMembers")
            .WithSummary("Membri di un gruppo con il numero di passkey registrate.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapDelete("/{id:guid}/members/{memberId:guid}/passkeys", async Task<NoContent> (Guid id, Guid memberId, PasskeyService s, CancellationToken ct) =>
            {
                await s.AdminResetAsync(id, memberId, ct);
                return TypedResults.NoContent();
            })
            .WithName("AdminResetMemberPasskeys")
            .WithSummary("Azzera le passkey di un membro: il nome torna non protetto e le sessioni verificate decadono.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }
}
