using Microsoft.AspNetCore.Mvc;
using PandaCount.Api.Infrastructure;

namespace PandaCount.Api.Endpoints;

/// <summary>
/// Tutti gli endpoint <c>/api/*</c>, un file per area (un tag OpenAPI). Ogni endpoint ha un operationId stabile
/// (WithName) perché il client TypeScript del frontend viene generato dall'OpenAPI.
/// </summary>
public static class ApiEndpoints
{
    public static void MapPandaCountApi(this IEndpointRouteBuilder app)
    {
        var api = app.MapGroup("/api")
            .ProducesProblem(StatusCodes.Status401Unauthorized)
            .ProducesProblem(StatusCodes.Status429TooManyRequests);

        // Endpoint del gruppo (token del link): 400 se l'header X-PandaCount-Member non è valido, 403 se quel membro
        // ha il nome protetto e manca la sua chiave, 409 sulle scritture se il gruppo è archiviato.
        // Li risponde AccessTokenMiddleware.
        var tenant = api.MapGroup("");
        DeclareGroupProblems(tenant);

        // L'ordine di registrazione è l'ordine dei percorsi in docs/openapi.json (e nel client generato):
        // per questo l'annullamento dallo storico viene dopo import ed export.
        tenant.MapGroup("").WithTags("Gruppo").MapCurrentGroup();
        tenant.MapGroup("/members").WithTags("Membri").MapMembers();
        tenant.MapGroup("/members/{id:guid}/keys").WithTags("Nomi protetti").MapMemberKeys();
        tenant.MapGroup("/entries").WithTags("Movimenti").MapEntries();
        tenant.MapGroup("").WithTags("Saldi").MapBalances();
        tenant.MapGroup("/stats").WithTags("Statistiche").MapStats();
        tenant.MapGroup("/audit").WithTags("Storico").MapAudit();
        tenant.MapGroup("").WithTags("Import ed export").RequireRateLimiting(RateLimits.ImportExport).MapImportExport();
        tenant.MapGroup("/audit").WithTags("Storico").MapAuditRevert();

        // Amministrazione (Admin__Token).
        var admin = api.MapGroup("/admin/groups").WithTags("Amministrazione");
        admin.MapAdminGroups();
        admin.MapAdminMembers();
        admin.MapBackup();
        admin.MapAdminAudit();

        // Qualsiasi altro /api/* risponde 404 (e non l'index.html del frontend).
        api.Map("/{**rest}", () => TypedResults.Problem(statusCode: StatusCodes.Status404NotFound, title: "Endpoint inesistente."))
            .ExcludeFromDescription();
    }

    /// <summary>Dichiara nell'OpenAPI le risposte comuni a tutti gli endpoint del gruppo (dopo le dichiarazioni dei singoli endpoint).</summary>
    private static void DeclareGroupProblems(IEndpointConventionBuilder g) => g.Finally(b =>
    {
        bool Has(int status) => b.Metadata.OfType<Microsoft.AspNetCore.Http.Metadata.IProducesResponseTypeMetadata>().Any(m => m.StatusCode == status);
        string[] problemJson = ["application/problem+json"];
        if (!Has(StatusCodes.Status400BadRequest))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status400BadRequest, typeof(ProblemDetails), problemJson));
        if (!Has(StatusCodes.Status403Forbidden))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status403Forbidden, typeof(ProblemDetails), problemJson));
        var writes = b.Metadata.OfType<HttpMethodMetadata>().SelectMany(m => m.HttpMethods)
            .Any(m => !HttpMethods.IsGet(m) && !HttpMethods.IsHead(m));
        if (writes && !Has(StatusCodes.Status409Conflict))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status409Conflict, typeof(ProblemDetails), problemJson));
    });
}
