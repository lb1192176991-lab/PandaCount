using System.Text.Json.Nodes;
using Microsoft.OpenApi;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Documento OpenAPI (<c>/openapi/v1.json</c>): è il contratto da cui il frontend genera il client
/// TypeScript. Una copia è versionata in <c>docs/openapi.json</c> (aggiornata dai test).
/// </summary>
public static class OpenApiSetup
{
    public const string BearerScheme = "LinkToken";
    public const string AdminScheme = "AdminToken";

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
                    Description = "Token del link condiviso del gruppo (la parte dopo /g#).",
                };
                doc.Components.SecuritySchemes[AdminScheme] = new OpenApiSecurityScheme
                {
                    Type = SecuritySchemeType.Http,
                    Scheme = "bearer",
                    Description = "Token di amministrazione dell'istanza (Admin__Token), solo per /api/admin/*.",
                };
                return Task.CompletedTask;
            });

            o.AddOperationTransformer(async (op, ctx, ct) =>
            {
                // Parametri di query enum: stessi valori stringa del JSON.
                foreach (var p in op.Parameters?.OfType<OpenApiParameter>() ?? [])
                {
                    if (p.In == ParameterLocation.Query && QueryEnums.Parameters.TryGetValue(p.Name ?? "", out var enumType))
                    {
                        p.Schema = new OpenApiSchema
                        {
                            Type = JsonSchemaType.String,
                            Enum = QueryEnums.WireValues(enumType).Select(v => (JsonNode)JsonValue.Create(v)!).ToList(),
                        };
                    }
                }

                // Import: corpo JSON (array di movimenti Tricount) oppure multipart con il campo "file".
                if (op.OperationId == "ImportTricount")
                {
                    var rows = await ctx.GetOrCreateSchemaAsync(typeof(List<TricountEntry>), null, ct);
                    op.RequestBody = new OpenApiRequestBody
                    {
                        Required = true,
                        Content = new Dictionary<string, OpenApiMediaType>
                        {
                            ["application/json"] = new() { Schema = rows },
                            ["multipart/form-data"] = new()
                            {
                                Schema = new OpenApiSchema
                                {
                                    Type = JsonSchemaType.Object,
                                    Required = new HashSet<string> { "file" },
                                    Properties = new Dictionary<string, IOpenApiSchema>
                                    {
                                        // Uno o più file con lo stesso nome di campo (es. spese + rimborsi).
                                        ["file"] = new OpenApiSchema
                                        {
                                            Type = JsonSchemaType.Array,
                                            Items = new OpenApiSchema { Type = JsonSchemaType.String, Format = "binary" },
                                        },
                                    },
                                },
                            },
                        },
                    };
                }

                // Export CSV: file binario (testo UTF-8 con BOM), non un oggetto.
                if (op.OperationId is "ExportEntriesCsv" or "ExportAuditCsv"
                    && op.Responses?.TryGetValue("200", out var ok) == true && ok is OpenApiResponse okResponse)
                {
                    okResponse.Content = new Dictionary<string, OpenApiMediaType>
                    {
                        ["text/csv"] = new() { Schema = new OpenApiSchema { Type = JsonSchemaType.String, Format = "binary" } },
                    };
                }

                var path = ctx.Description.RelativePath ?? "";
                if (!path.StartsWith("api/", StringComparison.Ordinal)) return;

                var isAdmin = path.StartsWith("api/admin/", StringComparison.Ordinal) || path == "api/admin";
                op.Security ??= [];
                op.Security.Add(new OpenApiSecurityRequirement
                {
                    [new OpenApiSecuritySchemeReference(isAdmin ? AdminScheme : BearerScheme, ctx.Document)] = [],
                });
                if (isAdmin) return;

                op.Parameters ??= [];
                op.Parameters.Add(new OpenApiParameter
                {
                    Name = PandaCountHeaders.Member,
                    In = ParameterLocation.Header,
                    Required = false,
                    Description = "Id del membro scelto in \"Chi sei?\": finisce come attore nello storico. Se manca l'attore è \"anonimo\".",
                    Schema = new OpenApiSchema { Type = JsonSchemaType.String, Format = "uuid" },
                });
            });
        });
}
