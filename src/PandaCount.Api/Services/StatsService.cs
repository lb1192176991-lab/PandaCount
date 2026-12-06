using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>Periodo delle statistiche: gli stessi <c>from</c>/<c>to</c> dell'elenco dei movimenti (estremi compresi).</summary>
public sealed class StatsFilter
{
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "from")]
    public DateOnly? From { get; set; }
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "to")]
    public DateOnly? To { get; set; }
}

/// <summary>
/// Statistiche del gruppo. Tutte le somme le fa il database (GROUP BY): in memoria arrivano solo le righe già
/// aggregate (una per tipo, categoria, mese, membro, valuta), mai i movimenti.
/// Contano solo i movimenti non eliminati; gli importi sono nella valuta del gruppo.
/// </summary>
public sealed class StatsService(PandaCountDbContext db, GroupContext group)
{
    public async Task<StatsDto> GetAsync(StatsFilter f, CancellationToken ct)
    {
        var currency = await db.Groups.Where(g => g.Id == group.GroupId).Select(g => g.Currency).FirstAsync(ct);

        var entries = db.Entries.AsNoTracking().Where(e => e.GroupId == group.GroupId && e.DeletedAt == null);
        if (f.From is { } from) entries = entries.Where(e => e.Date >= from);
        if (f.To is { } to) entries = entries.Where(e => e.Date <= to);
        var expenses = entries.Where(e => e.Type == EntryType.Expense);

        var byType = await entries
            .GroupBy(e => e.Type)
            .Select(g => new { Type = g.Key, Total = g.Sum(e => e.TotalCents), Count = g.Count() })
            .ToListAsync(ct);
        var expense = byType.FirstOrDefault(t => t.Type == EntryType.Expense);
        var income = byType.FirstOrDefault(t => t.Type == EntryType.Income);
        var transfer = byType.FirstOrDefault(t => t.Type == EntryType.Transfer);
        var expensesCents = expense?.Total ?? 0;
        var expenseCount = expense?.Count ?? 0;

        // Categoria vuota e categoria assente sono la stessa cosa ("senza categoria").
        var categoryRows = await expenses
            .GroupBy(e => e.Category)
            .Select(g => new { Category = g.Key, Total = g.Sum(e => e.TotalCents), Count = g.Count() })
            .ToListAsync(ct);
        var categories = categoryRows
            .GroupBy(r => string.IsNullOrWhiteSpace(r.Category) ? null : r.Category)
            .Select(g => new CategoryStatDto(g.Key, g.Sum(r => r.Total), g.Sum(r => r.Count)))
            .OrderByDescending(c => c.ExpensesCents)
            .ThenBy(c => c.Category is null) // a parità di importo "senza categoria" va in fondo
            .ThenBy(c => c.Category, StringComparer.Ordinal)
            .ToList();

        var monthRows = await entries
            .Where(e => e.Type != EntryType.Transfer)
            .GroupBy(e => new { e.Date.Year, e.Date.Month, e.Type })
            .Select(g => new { g.Key.Year, g.Key.Month, g.Key.Type, Total = g.Sum(e => e.TotalCents), Count = g.Count() })
            .ToListAsync(ct);
        var months = monthRows
            .GroupBy(r => (r.Year, r.Month))
            .OrderBy(g => g.Key.Year).ThenBy(g => g.Key.Month)
            .Select(g =>
            {
                var e = g.FirstOrDefault(r => r.Type == EntryType.Expense);
                var i = g.FirstOrDefault(r => r.Type == EntryType.Income);
                return new MonthStatDto($"{g.Key.Year:D4}-{g.Key.Month:D2}", e?.Total ?? 0, e?.Count ?? 0, i?.Total ?? 0, i?.Count ?? 0);
            })
            .ToList();

        var paid = await expenses
            .GroupBy(e => e.PaidById)
            .Select(g => new { MemberId = g.Key, Total = g.Sum(e => e.TotalCents) })
            .ToDictionaryAsync(r => r.MemberId, r => r.Total, ct);
        var shares = await expenses
            .SelectMany(e => e.Shares)
            .GroupBy(s => s.MemberId)
            .Select(g => new { MemberId = g.Key, Total = g.Sum(s => s.AmountCents) })
            .ToDictionaryAsync(r => r.MemberId, r => r.Total, ct);
        // Solo chi compare nelle spese del periodo, come pagante o con una quota.
        var memberIds = paid.Keys.Union(shares.Keys).ToList();
        var memberRows = await db.Members.AsNoTracking()
            .Where(m => m.GroupId == group.GroupId && memberIds.Contains(m.Id))
            .Select(m => new { m.Id, m.Name, m.ArchivedAt })
            .ToListAsync(ct);
        var members = memberRows
            .Select(m => new MemberStatDto(m.Id, m.Name, m.ArchivedAt is not null, paid.GetValueOrDefault(m.Id), shares.GetValueOrDefault(m.Id)))
            .OrderBy(m => m.MemberName, StringComparer.OrdinalIgnoreCase).ThenBy(m => m.MemberId)
            .ToList();

        var largest = await expenses
            .OrderByDescending(e => e.TotalCents).ThenByDescending(e => e.Date).ThenBy(e => e.Id)
            .Select(e => new LargestExpenseDto(e.Id, e.Date, e.Description, e.Category, e.PaidBy!.Name, e.TotalCents))
            .FirstOrDefaultAsync(ct);

        var currencyRows = await expenses
            .Where(e => e.OriginalCurrency != null)
            .GroupBy(e => e.OriginalCurrency)
            .Select(g => new
            {
                Currency = g.Key,
                Original = g.Sum(e => e.OriginalTotalCents ?? 0),
                Total = g.Sum(e => e.TotalCents),
                Count = g.Count(),
            })
            .ToListAsync(ct);
        var currencies = currencyRows
            .Select(r => new CurrencyStatDto(r.Currency!, r.Original, r.Total, r.Count))
            .OrderByDescending(c => c.ExpensesCents).ThenBy(c => c.Currency, StringComparer.Ordinal)
            .ToList();

        return new StatsDto(
            currency,
            f.From,
            f.To,
            expensesCents,
            expenseCount,
            income?.Total ?? 0,
            income?.Count ?? 0,
            transfer?.Count ?? 0,
            byType.Sum(t => t.Count),
            Average(expensesCents, expenseCount),
            largest,
            categories,
            months,
            members,
            currencies);
    }

    /// <summary>Media in centesimi interi, arrotondata alla metà lontano da zero (gli importi non sono mai negativi).</summary>
    public static long Average(long totalCents, int count) =>
        count <= 0 ? 0 : (long)Math.Round((decimal)totalCents / count, MidpointRounding.AwayFromZero);
}
