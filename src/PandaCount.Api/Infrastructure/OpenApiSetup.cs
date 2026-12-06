using System.Text.Json.Nodes;
using Microsoft.OpenApi;
using PandaCount.Shared;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Documento OpenAPI (<c>/openapi/v1.json</c>): è il contratto da cui il frontend genera il client
/// TypeScript. Una copia è versionata in <c>docs/openapi.json</c> (aggiornata dai test).
/// </summary>
public static class OpenApiSetup
{
    public const string BearerScheme = "LinkToken";

    public static IServiceCollection AddPandaCountOpenApi(this IServiceCollection services) =>
        services.AddOpenApi(o =>
        {
            o.AddDocumentTransformer((doc, _, _) =>
            {
                doc.Info = new OpenApiInfo
                {
                    Title = "PandaCount API",
                    Version = "v1",
                    Description =
                        "API di PandaCount. Tutti gli endpoint /api/* richiedono `Authorization: Bearer <token del link>`. " +
                        "Gli importi sono centesimi interi; le date dei movimenti sono AAAA-MM-GG.",
                };
                doc.Servers = [];
                doc.Components ??= new OpenApiComponents();
                doc.Components.SecuritySchemes ??= new Dictionary<string, IOpenApiSecurityScheme>();
                doc.Components.SecuritySchemes[BearerScheme] = new OpenApiSecurityScheme
                {
                    Type = SecuritySchemeType.Http,
                    Scheme = "bearer",
                    Description = "Token del link condiviso del gruppo (la parte dopo /g/).",
                };
                return Task.CompletedTask;
            });

            o.AddOperationTransformer((op, ctx, _) =>
            {
                var path = ctx.Description.RelativePath ?? "";
                if (!path.StartsWith("api/", StringComparison.Ordinal)) return Task.CompletedTask;

                op.Security ??= [];
                op.Security.Add(new OpenApiSecurityRequirement
                {
                    [new OpenApiSecuritySchemeReference(BearerScheme, ctx.Document)] = [],
                });

                op.Parameters ??= [];
                op.Parameters.Add(new OpenApiParameter
                {
                    Name = PandaCountHeaders.Member,
                    In = ParameterLocation.Header,
                    Required = false,
                    Description = "Id del membro scelto in \"Chi sei?\": finisce come attore nello storico. Se manca l'attore è \"anonimo\".",
                    Schema = new OpenApiSchema { Type = JsonSchemaType.String, Format = "uuid" },
                });
                return Task.CompletedTask;
            });
        });
}
