using PandaCount.Api.Services;

namespace PandaCount.Api.Endpoints;

/// <summary>Endpoint delle statistiche del gruppo (token del link).</summary>
public static class StatsEndpoints
{
    public static void MapStats(this RouteGroupBuilder g)
    {
        g.MapGet("/", ([AsParameters] StatsFilter filter, StatsService s, CancellationToken ct) => s.GetAsync(filter, ct))
            .WithName("GetStats")
            .WithSummary("Statistiche del periodo (from/to come nell'elenco dei movimenti): spese totali, per categoria, per mese e per membro, " +
                         "media e spesa più grande, entrate a parte, trasferimenti esclusi. Importi nella valuta del gruppo.");
    }
}
