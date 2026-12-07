using PandaCount.Api.Services;

namespace PandaCount.Api.Endpoints;

/// <summary>Gruppo corrente (token del link).</summary>
public static class GroupEndpoints
{
    public static void MapCurrentGroup(this RouteGroupBuilder g)
    {
        g.MapGet("/me", (GroupService s, CancellationToken ct) => s.GetMeAsync(ct))
            .WithName("GetMe")
            .WithSummary("Gruppo corrente e membro scelto in \"Chi sei?\" (header X-PandaCount-Member).")
            .ProducesProblem(StatusCodes.Status400BadRequest);
    }
}
