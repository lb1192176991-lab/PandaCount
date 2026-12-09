using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Mvc;
using Microsoft.OpenApi;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Backup e ripristino completo di un gruppo: solo amministrazione (<c>/api/admin/groups</c>, Admin__Token).</summary>
public static class BackupEndpoints
{
    public static void MapBackup(this RouteGroupBuilder g)
    {
        g.MapGet("/{id:guid}/backup", async (Guid id, BackupService s, TimeProvider time, CancellationToken ct) =>
            {
                var backup = await s.BackupAsync(id, ct);
                var name = $"pandacount-backup-{id.ToString("N")[..8]}-{time.GetUtcNow():yyyyMMdd-HHmm}.json";
                return TypedResults.File(BackupService.Serialize(backup), "application/json", name);
            })
            .WithName("AdminBackupGroup")
            .WithSummary("Scarica il backup completo di un gruppo: membri, movimenti (anche eliminati), storico e hash delle chiavi dei nomi protetti.")
            .WithDescription("Il file non contiene il token del gruppo né il suo hash, e nemmeno le chiavi dei link personali. " +
                             "Contiene però tutti i dati del gruppo: va custodito come il database.")
            .Produces<GroupBackupDto>(StatusCodes.Status200OK, "application/json")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/restore", Restore)
            .WithName("AdminRestoreGroup")
            .WithSummary("Ripristina un backup come gruppo NUOVO, con un link nuovo (il token in chiaro compare solo in questa risposta).")
            .WithDescription("Corpo: il file di backup come application/json, oppure multipart/form-data con un solo file nel campo 'file' (massimo 25 MB). " +
                             "Mantiene gli id del backup se nell'istanza non esistono già; se il gruppo esiste risponde 409 (code backup_group_exists; " +
                             "backup_ids_in_use se esistono già membri, movimenti o chiavi). Con newIds=true rigenera tutti gli id, rimappando i riferimenti " +
                             "e lo storico: in quel caso le chiavi dei nomi protetti si scartano. Tutto o niente: con un solo errore non si ripristina nulla (400 con l'elenco).")
            // Niente Accepts: filtrerebbe l'endpoint per Content-Type (e un tipo non previsto finirebbe nel 404 generico).
            .AddOpenApiOperationTransformer((op, ctx, _) =>
            {
                op.RequestBody = new OpenApiRequestBody
                {
                    Required = true,
                    Content = new Dictionary<string, OpenApiMediaType>
                    {
                        // Riferimento allo schema del backup (lo registra la risposta di GET .../backup): uno schema
                        // ricopiato qui perderebbe i "null" dei campi annidati facoltativi (es. members[].payment).
                        ["application/json"] = new() { Schema = new OpenApiSchemaReference(nameof(GroupBackupDto), ctx.Document) },
                        ["multipart/form-data"] = new()
                        {
                            Schema = new OpenApiSchema
                            {
                                Type = JsonSchemaType.Object,
                                Required = new HashSet<string> { "file" },
                                Properties = new Dictionary<string, IOpenApiSchema>
                                {
                                    ["file"] = new OpenApiSchema { Type = JsonSchemaType.String, Format = "binary" },
                                },
                            },
                        },
                    },
                };
                return Task.CompletedTask;
            })
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge)
            .ProducesProblem(StatusCodes.Status415UnsupportedMediaType)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable)
            .WithMetadata(new RequestSizeLimitAttribute(BackupService.MaxFileBytes))
            .WithRequestTimeout(RequestTimeouts.Import)
            .DisableAntiforgery();
    }

    private static async Task<Results<Created<RestoreGroupResultDto>, ProblemHttpResult>> Restore(
        HttpRequest request, RestoreService s, CancellationToken ct, bool newIds = false)
    {
        RestoreGroupResultDto result;
        if (request.HasFormContentType)
        {
            // Il file resta in memoria (filesystem in sola lettura): la soglia è sopra il limite della richiesta.
            IFormCollection form;
            try
            {
                form = await request.ReadFormAsync(new FormOptions
                {
                    MultipartBodyLengthLimit = BackupService.MaxFileBytes,
                    MemoryBufferThreshold = (int)BackupService.MaxFileBytes + 64 * 1024,
                    ValueCountLimit = 8,
                }, ct);
            }
            catch (InvalidDataException)
            {
                return TypedResults.Problem(statusCode: StatusCodes.Status413PayloadTooLarge,
                    title: $"Richiesta non valida o troppo grande (massimo {BackupService.MaxFileBytes / 1024 / 1024} MB).");
            }
            if (form.Files.Count != 1)
                return TypedResults.Problem(statusCode: StatusCodes.Status400BadRequest,
                    title: "Serve un solo file di backup nella richiesta (campo 'file').");
            await using var stream = form.Files[0].OpenReadStream();
            result = await s.RestoreAsync(stream, newIds, ct);
        }
        else if (request.HasJsonContentType())
        {
            result = await s.RestoreAsync(request.Body, newIds, ct);
        }
        else
        {
            return TypedResults.Problem(statusCode: StatusCodes.Status415UnsupportedMediaType,
                title: "Invia il backup come application/json o multipart/form-data.");
        }
        return TypedResults.Created($"/api/admin/groups/{result.Group.Id}", result);
    }
}
