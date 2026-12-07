using PandaCount.Api.Data;

namespace PandaCount.Api.Endpoints;

/// <summary>Controllo di salute per orchestratori e proxy: non richiede token.</summary>
public static class HealthEndpoints
{
    public static void MapHealth(this IEndpointRouteBuilder app)
    {
        app.MapGet("/healthz", async (PandaCountDbContext db, CancellationToken ct) =>
            {
                try
                {
                    return await db.Database.CanConnectAsync(ct)
                        ? Results.Text("ok")
                        : Results.Text("database non raggiungibile", statusCode: StatusCodes.Status503ServiceUnavailable);
                }
                catch (Exception)
                {
                    return Results.Text("database non raggiungibile", statusCode: StatusCodes.Status503ServiceUnavailable);
                }
            })
            .WithName("Health")
            .WithTags("Sistema")
            .WithSummary("200 se il database risponde, 503 altrimenti. Non richiede token.")
            .Produces<string>(StatusCodes.Status200OK, "text/plain")
            .Produces<string>(StatusCodes.Status503ServiceUnavailable, "text/plain");
    }
}
