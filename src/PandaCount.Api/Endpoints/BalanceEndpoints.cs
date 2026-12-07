using PandaCount.Api.Services;

namespace PandaCount.Api.Endpoints;

/// <summary>Saldi e rimborsi suggeriti (token del link).</summary>
public static class BalanceEndpoints
{
    public static void MapBalances(this RouteGroupBuilder g)
    {
        g.MapGet("/balances", (BalanceService s, CancellationToken ct) => s.GetBalancesAsync(ct))
            .WithName("GetBalances")
            .WithSummary("Saldo di ogni membro (pagato meno dovuto); la somma è sempre zero.");

        g.MapGet("/settlements", (BalanceService s, CancellationToken ct) => s.GetSettlementsAsync(ct))
            .WithName("GetSettlements")
            .WithSummary("Rimborsi suggeriti. Per segnarne uno come pagato crea un movimento transfer: pagante = from, quota = to.");
    }
}
