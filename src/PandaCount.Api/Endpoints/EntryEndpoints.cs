using Microsoft.AspNetCore.Http.HttpResults;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Movimenti del gruppo (token del link).</summary>
public static class EntryEndpoints
{
    public static void MapEntries(this RouteGroupBuilder g)
    {
        g.MapGet("/", ([AsParameters] EntryFilter filter, EntryService s, CancellationToken ct, int page = 1, int pageSize = 50) =>
                s.ListAsync(filter, page, pageSize, ct))
            .WithName("ListEntries")
            .WithSummary("Movimenti più recenti per primi, con filtri e paginazione (pageSize massimo 500).");

        g.MapGet("/monthly-totals", ([AsParameters] EntryFilter filter, EntryService s, CancellationToken ct) =>
                s.MonthlyTotalsAsync(filter, ct))
            .WithName("ListMonthlyTotals")
            .WithSummary("Totale delle spese per mese (non cancellate), con gli stessi filtri dell'elenco; mesi più recenti per primi.");

        g.MapGet("/categories", (EntryService s, CancellationToken ct) => s.CategoriesAsync(ct))
            .WithName("ListCategories")
            .WithSummary("Categorie già usate nei movimenti.");

        g.MapGet("/currencies", (EntryService s, CancellationToken ct) => s.CurrenciesAsync(ct))
            .WithName("ListEntryCurrencies")
            .WithSummary("Valute originali già usate nei movimenti del gruppo, con l'ultimo cambio usato (la più recente per prima).");

        g.MapGet("/{id:guid}", (Guid id, EntryService s, CancellationToken ct) => s.GetAsync(id, ct))
            .WithName("GetEntry")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Created<EntryDto>> (EntryRequest req, EntryService s, CancellationToken ct) =>
            {
                var e = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/entries/{e.Id}", e);
            })
            .WithName("CreateEntry")
            .ProducesValidationProblem();

        g.MapPut("/{id:guid}", (Guid id, EntryRequest req, EntryService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("UpdateEntry")
            .WithSummary("Modifica un movimento. Con expectedVersion diversa dalla versione attuale risponde 409 con code entry_conflict.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, EntryService s, CancellationToken ct, int? expectedVersion = null) =>
            {
                await s.DeleteAsync(id, expectedVersion, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteEntry")
            .WithSummary("Cancellazione logica (ripristinabile). Con expectedVersion diversa dalla versione attuale risponde 409 con code entry_conflict.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapPost("/{id:guid}/restore", (Guid id, EntryService s, CancellationToken ct) => s.RestoreAsync(id, ct))
            .WithName("RestoreEntry")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapGet("/{id:guid}/history", (Guid id, EntryService s, CancellationToken ct) => s.HistoryAsync(id, ct))
            .WithName("GetEntryHistory")
            .WithSummary("Eventi dello storico del movimento, dal più vecchio.")
            .ProducesProblem(StatusCodes.Status404NotFound);
    }
}
