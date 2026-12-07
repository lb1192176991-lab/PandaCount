using System.Net;
using System.Net.Http.Json;
using PandaCount.Api.Services;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>
/// GET /api/stats: spese totali, per categoria, per mese e per membro, sempre nella valuta del gruppo;
/// entrate a parte, trasferimenti e movimenti eliminati esclusi.
/// </summary>
public class StatsTests
{
    private sealed record Setup(TestApp App, TestGroup Group, MemberDto Anna, MemberDto Bruno, MemberDto Carla, EntryDto Usd);

    private static DateOnly Day(int month, int day) => new(2026, month, day);

    private static async Task<StatsDto> StatsAsync(TestGroup g, string query = "") =>
        (await g.Client().GetFromJsonAsync<StatsDto>("/api/stats" + query))!;

    /// <summary>
    /// Ottobre: 30,00 Cibo (Anna, in tre). Novembre: 10,01 Cibo (Bruno, in due) e 5,00 senza categoria (Anna, da sola).
    /// Dicembre: entrata 20,00, trasferimento 7,00, spesa eliminata 9,99, spesa di 50,00 USD a 0,9225 = 46,13 Viaggi.
    /// </summary>
    private static async Task<Setup> CreateAsync()
    {
        var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");

        await g.AddEntryAsync(Requests.Expense(anna.Id, 3000, anna.Id, bruno.Id, carla.Id) with { Date = Day(10, 5), Category = "Cibo" });
        await g.AddEntryAsync(Requests.Expense(bruno.Id, 1001, anna.Id, bruno.Id) with { Date = Day(11, 10), Category = "Cibo" });
        await g.AddEntryAsync(Requests.Expense(anna.Id, 500, anna.Id) with { Date = Day(11, 30) });
        await g.AddEntryAsync(Requests.Exact(EntryType.Income, carla.Id, 2000, (anna.Id, 2000)) with { Date = Day(12, 1), Category = "Cibo" });
        await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, bruno.Id, 700, (anna.Id, 700)) with { Date = Day(12, 2) });
        var deleted = await g.AddEntryAsync(Requests.Expense(carla.Id, 999, carla.Id) with { Date = Day(12, 3), Category = "Svago" });
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/entries/{deleted.Id}")).StatusCode);
        var usd = await g.AddEntryAsync(Requests.Expense(anna.Id, 5000, anna.Id, bruno.Id) with
        {
            Date = Day(12, 4),
            Category = "Viaggi",
            Description = "Taxi a New York",
            OriginalCurrency = "USD",
            ExchangeRate = 0.9225m,
        });
        Assert.Equal(4613, usd.TotalCents);
        return new Setup(app, g, anna, bruno, carla, usd);
    }

    [Fact]
    public async Task Totals_count_expenses_keep_income_apart_and_ignore_transfers_and_deleted_entries()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var stats = await StatsAsync(s.Group);

        Assert.Equal("EUR", stats.Currency);
        Assert.Null(stats.From);
        Assert.Null(stats.To);
        // 30,00 + 10,01 + 5,00 + 46,13: né l'entrata, né il trasferimento, né la spesa eliminata.
        Assert.Equal(9114, stats.ExpensesCents);
        Assert.Equal(4, stats.ExpenseCount);
        Assert.Equal(2000, stats.IncomeCents);
        Assert.Equal(1, stats.IncomeCount);
        Assert.Equal(1, stats.TransferCount);
        Assert.Equal(6, stats.EntryCount);
        // 91,14 / 4 = 22,785 → 22,79.
        Assert.Equal(2279, stats.AverageExpenseCents);
        Assert.Equal(
            new LargestExpenseDto(s.Usd.Id, Day(12, 4), "Taxi a New York", "Viaggi", "Anna", 4613),
            stats.LargestExpense);
    }

    [Fact]
    public async Task Categories_are_sorted_by_amount_and_count_only_expenses()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var stats = await StatsAsync(s.Group);

        // L'entrata in "Cibo" e la spesa eliminata in "Svago" non compaiono.
        Assert.Equal(
            [new CategoryStatDto("Viaggi", 4613, 1), new CategoryStatDto("Cibo", 4001, 2), new CategoryStatDto(null, 500, 1)],
            stats.Categories);
        Assert.Equal(stats.ExpensesCents, stats.Categories.Sum(c => c.ExpensesCents));
    }

    [Fact]
    public async Task Months_are_in_chronological_order_with_expenses_and_income()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var stats = await StatsAsync(s.Group);

        Assert.Equal(
            [
                new MonthStatDto("2026-10", 3000, 1, 0, 0),
                new MonthStatDto("2026-11", 1501, 2, 0, 0),
                new MonthStatDto("2026-12", 4613, 1, 2000, 1),
            ],
            stats.Months);
    }

    [Fact]
    public async Task A_month_with_only_income_is_listed_and_one_with_only_transfers_is_not()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        await g.AddEntryAsync(Requests.Exact(EntryType.Income, anna.Id, 1500, (bruno.Id, 1500)) with { Date = Day(3, 1) });
        await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, anna.Id, 900, (bruno.Id, 900)) with { Date = Day(4, 1) });

        var stats = await StatsAsync(g);
        Assert.Equal([new MonthStatDto("2026-03", 0, 0, 1500, 1)], stats.Months);
        Assert.Equal(0, stats.ExpensesCents);
        Assert.Equal(1500, stats.IncomeCents);
        Assert.Equal(2, stats.EntryCount);
        Assert.Null(stats.LargestExpense);
        // Entrate e trasferimenti non fanno comparire i membri: la tabella è delle spese.
        Assert.Empty(stats.Members);
    }

    [Fact]
    public async Task Members_show_what_they_paid_and_their_share_of_the_expenses()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var stats = await StatsAsync(s.Group);

        long UsdShare(MemberDto m) => s.Usd.Shares.Single(x => x.MemberId == m.Id).AmountCents;
        // Resto di 10,01 in due: il centesimo va ad Anna (prima in ordine di nome).
        Assert.Equal(
            [
                new MemberStatDto(s.Anna.Id, "Anna", false, 3000 + 500 + 4613, 1000 + 501 + 500 + UsdShare(s.Anna)),
                new MemberStatDto(s.Bruno.Id, "Bruno", false, 1001, 1000 + 500 + UsdShare(s.Bruno)),
                new MemberStatDto(s.Carla.Id, "Carla", false, 0, 1000),
            ],
            stats.Members);
        // Pagato e parti hanno lo stesso totale: le spese.
        Assert.Equal(stats.ExpensesCents, stats.Members.Sum(m => m.PaidCents));
        Assert.Equal(stats.ExpensesCents, stats.Members.Sum(m => m.ShareCents));
    }

    [Fact]
    public async Task Archived_members_are_flagged()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        (await s.Group.Client().PutAsJsonAsync($"/api/members/{s.Carla.Id}", new UpdateMemberRequest(null, true))).EnsureSuccessStatusCode();

        var stats = await StatsAsync(s.Group);
        Assert.True(stats.Members.Single(m => m.MemberId == s.Carla.Id).IsArchived);
        Assert.False(stats.Members.Single(m => m.MemberId == s.Anna.Id).IsArchived);
    }

    [Fact]
    public async Task Period_filters_include_both_ends()
    {
        var s = await CreateAsync();
        await using var _ = s.App;

        var november = await StatsAsync(s.Group, "?from=2026-11-10&to=2026-11-30");
        Assert.Equal(Day(11, 10), november.From);
        Assert.Equal(Day(11, 30), november.To);
        Assert.Equal(1501, november.ExpensesCents);
        Assert.Equal(2, november.ExpenseCount);
        Assert.Equal(2, november.EntryCount);
        Assert.Equal(0, november.IncomeCents);
        Assert.Equal(751, november.AverageExpenseCents); // 750,5 → 751
        Assert.Equal(1001, november.LargestExpense!.TotalCents);
        Assert.Equal([new MonthStatDto("2026-11", 1501, 2, 0, 0)], november.Months);
        Assert.Equal([new CategoryStatDto("Cibo", 1001, 1), new CategoryStatDto(null, 500, 1)], november.Categories);
        // Carla non ha né pagato né quote a novembre.
        Assert.Equal(
            [new MemberStatDto(s.Anna.Id, "Anna", false, 500, 1001), new MemberStatDto(s.Bruno.Id, "Bruno", false, 1001, 500)],
            november.Members);
        Assert.Empty(november.OriginalCurrencies);

        // Un giorno prima o dopo e la spesa del 10 o del 30 esce.
        Assert.Equal(500, (await StatsAsync(s.Group, "?from=2026-11-11&to=2026-11-30")).ExpensesCents);
        Assert.Equal(1001, (await StatsAsync(s.Group, "?from=2026-11-10&to=2026-11-29")).ExpensesCents);

        // Solo from, solo to.
        var fromDecember = await StatsAsync(s.Group, "?from=2026-12-01");
        Assert.Equal((4613L, 2000L, 1, 3), (fromDecember.ExpensesCents, fromDecember.IncomeCents, fromDecember.TransferCount, fromDecember.EntryCount));
        Assert.Null(fromDecember.To);
        var untilOctober = await StatsAsync(s.Group, "?to=2026-10-31");
        Assert.Equal((3000L, 1), (untilOctober.ExpensesCents, untilOctober.EntryCount));

        // Intervallo al contrario: nessun movimento, non un errore (come nell'elenco).
        var reversed = await StatsAsync(s.Group, "?from=2026-12-31&to=2026-01-01");
        Assert.Equal(0, reversed.EntryCount);
        Assert.Empty(reversed.Months);
    }

    [Fact]
    public async Task Invalid_dates_are_rejected()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        Assert.Equal(HttpStatusCode.BadRequest, (await s.Group.Client().GetAsync("/api/stats?from=ieri")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await s.Group.Client().GetAsync("/api/stats?to=2026-02-30")).StatusCode);
    }

    [Fact]
    public async Task Deleted_entries_are_excluded_until_restored()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var kept = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id));
        var gone = await g.AddEntryAsync(Requests.Expense(anna.Id, 2500, anna.Id) with { Category = "Svago" });

        (await g.Client().DeleteAsync($"/api/entries/{gone.Id}")).EnsureSuccessStatusCode();
        var stats = await StatsAsync(g);
        Assert.Equal((1000L, 1, 1), (stats.ExpensesCents, stats.ExpenseCount, stats.EntryCount));
        Assert.Equal(kept.Id, stats.LargestExpense!.Id);
        Assert.Equal([new CategoryStatDto(null, 1000, 1)], stats.Categories);
        Assert.Equal([new MemberStatDto(anna.Id, "Anna", false, 1000, 1000)], stats.Members);

        (await g.Client().PostAsync($"/api/entries/{gone.Id}/restore", null)).EnsureSuccessStatusCode();
        stats = await StatsAsync(g);
        Assert.Equal((3500L, 2), (stats.ExpensesCents, stats.ExpenseCount));
        Assert.Equal(gone.Id, stats.LargestExpense!.Id);
    }

    [Fact]
    public async Task Foreign_currency_expenses_count_converted_and_are_also_totalled_per_original_currency()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var g = s.Group;
        // Altri 10,00 USD a 0,9 = 9,00; 1.000 JPY a 0,0061 = 6,10; un'entrata in USD e una spesa in USD eliminata non contano.
        await g.AddEntryAsync(Requests.Expense(s.Bruno.Id, 1000, s.Bruno.Id) with { OriginalCurrency = "USD", ExchangeRate = 0.9m });
        await g.AddEntryAsync(Requests.Expense(s.Bruno.Id, 100000, s.Bruno.Id) with { OriginalCurrency = "JPY", ExchangeRate = 0.0061m });
        await g.AddEntryAsync(Requests.Exact(EntryType.Income, s.Bruno.Id, 700, (s.Anna.Id, 700)) with { OriginalCurrency = "USD", ExchangeRate = 0.9m });
        var gone = await g.AddEntryAsync(Requests.Expense(s.Bruno.Id, 300, s.Bruno.Id) with { OriginalCurrency = "USD", ExchangeRate = 0.9m });
        (await g.Client().DeleteAsync($"/api/entries/{gone.Id}")).EnsureSuccessStatusCode();

        var stats = await StatsAsync(g);
        Assert.Equal(9114 + 900 + 610, stats.ExpensesCents);
        Assert.Equal(
            [new CurrencyStatDto("USD", 6000, 4613 + 900, 2), new CurrencyStatDto("JPY", 100000, 610, 1)],
            stats.OriginalCurrencies);
        // Le parti dei membri restano nella valuta del gruppo e tornano con il totale.
        Assert.Equal(stats.ExpensesCents, stats.Members.Sum(m => m.ShareCents));
        Assert.Equal(stats.ExpensesCents, stats.Members.Sum(m => m.PaidCents));
    }

    [Fact]
    public async Task Stats_are_limited_to_the_group()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var b = await s.App.CreateGroupAsync("Gruppo B");
        var dario = await b.AddMemberAsync("Dario");
        await b.AddEntryAsync(Requests.Expense(dario.Id, 250, dario.Id) with { Category = "Cibo" });

        var statsB = await StatsAsync(b);
        Assert.Equal((250L, 1, 1), (statsB.ExpensesCents, statsB.ExpenseCount, statsB.EntryCount));
        Assert.Equal([new CategoryStatDto("Cibo", 250, 1)], statsB.Categories);
        Assert.Equal([new MemberStatDto(dario.Id, "Dario", false, 250, 250)], statsB.Members);
        Assert.Equal([new MonthStatDto("2026-12", 250, 1, 0, 0)], statsB.Months);
        Assert.Empty(statsB.OriginalCurrencies);
        Assert.Equal("Dario", statsB.LargestExpense!.PaidByName);

        // Il gruppo A non vede la spesa di B.
        Assert.Equal(9114, (await StatsAsync(s.Group)).ExpensesCents);

        Assert.Equal(HttpStatusCode.Unauthorized, (await s.App.Anonymous().GetAsync("/api/stats")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await s.App.ForToken("token-che-non-esiste").GetAsync("/api/stats")).StatusCode);
    }

    [Fact]
    public async Task Empty_group_has_zero_totals_and_empty_lists()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        await g.AddMemberAsync("Anna");

        var stats = await StatsAsync(g);
        Assert.Equal("EUR", stats.Currency);
        Assert.Equal(0, stats.ExpensesCents);
        Assert.Equal(0, stats.ExpenseCount);
        Assert.Equal(0, stats.IncomeCents);
        Assert.Equal(0, stats.IncomeCount);
        Assert.Equal(0, stats.TransferCount);
        Assert.Equal(0, stats.EntryCount);
        Assert.Equal(0, stats.AverageExpenseCents);
        Assert.Null(stats.LargestExpense);
        Assert.Empty(stats.Categories);
        Assert.Empty(stats.Months);
        Assert.Empty(stats.Members);
        Assert.Empty(stats.OriginalCurrencies);
    }

    [Fact]
    public async Task Archived_group_can_still_read_its_stats()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        (await s.App.Admin().PutAsJsonAsync($"/api/admin/groups/{s.Group.Id}", new UpdateGroupRequest(null, true))).EnsureSuccessStatusCode();
        Assert.Equal(9114, (await StatsAsync(s.Group)).ExpensesCents);
    }

    [Theory]
    [InlineData(0, 0, 0)]
    [InlineData(1000, 0, 0)]
    [InlineData(1000, 3, 333)]
    [InlineData(2000, 3, 667)]
    [InlineData(1, 2, 1)] // metà esatta: lontano da zero
    [InlineData(3, 2, 2)]
    [InlineData(9114, 4, 2279)]
    public void Average_rounds_half_away_from_zero(long total, int count, long expected) =>
        Assert.Equal(expected, StatsService.Average(total, count));
}
