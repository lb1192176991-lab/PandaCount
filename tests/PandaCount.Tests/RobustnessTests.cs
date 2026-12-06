using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>Casi limite dell'API: concorrenza, importi enormi, testo non valido, paginazione, gruppi archiviati.</summary>
public class RobustnessTests
{
    [Fact]
    public async Task Changing_the_payer_updates_name_in_response_and_history()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");
        var e = await g.AddEntryAsync(Requests.Exact(EntryType.Expense, anna.Id, 1000, (anna.Id, 500), (bruno.Id, 500)));

        var res = await g.Client().PutAsJsonAsync($"/api/entries/{e.Id}",
            Requests.Exact(EntryType.Expense, bruno.Id, 1000, (bruno.Id, 400), (carla.Id, 600)));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var updated = (await res.Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Equal(bruno.Id, updated.PaidById);
        Assert.Equal("Bruno", updated.PaidByName);
        Assert.Equal(["Bruno", "Carla"], updated.Shares.Select(s => s.MemberName));

        var history = (await g.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{e.Id}/history"))!;
        var after = history.Last().After!.Value;
        Assert.Equal(bruno.Id, after.GetProperty("paidById").GetGuid());
        Assert.Equal("Bruno", after.GetProperty("paidByName").GetString());
        Assert.Equal(["Bruno", "Carla"], after.GetProperty("shares").EnumerateArray().Select(s => s.GetProperty("memberName").GetString()));
        Assert.Equal("Anna", history.Last().Before!.Value.GetProperty("paidByName").GetString());

        // Anche la rilettura dal database coincide.
        Assert.Equal("Bruno", (await g.Client().GetFromJsonAsync<EntryDto>($"/api/entries/{e.Id}"))!.PaidByName);
    }

    [Fact]
    public async Task Amounts_above_the_maximum_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var c = g.Client();

        Assert.Equal(HttpStatusCode.Created, (await c.PostAsJsonAsync("/api/entries",
            Requests.Exact(EntryType.Expense, a.Id, Limits.MaxAmountCents, (a.Id, Limits.MaxAmountCents)))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries",
            Requests.Exact(EntryType.Expense, a.Id, Limits.MaxAmountCents + 1, (a.Id, Limits.MaxAmountCents + 1)))).StatusCode);
        // Quote enormi che sommate andrebbero in overflow.
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries",
            Requests.Exact(EntryType.Expense, a.Id, 0, (a.Id, long.MaxValue), (b.Id, long.MaxValue)))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries",
            Requests.Expense(a.Id, long.MaxValue, a.Id, b.Id))).StatusCode);
        var weights = new EntryRequest(new DateOnly(2026, 12, 1), EntryType.Expense, "Pesi", a.Id, 100, SplitMode.Weights,
            [new ShareInput(a.Id, Weight: int.MaxValue), new ShareInput(b.Id, Weight: int.MaxValue)]);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries", weights)).StatusCode);

        // I saldi restano calcolabili.
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/balances")).StatusCode);
    }

    [Fact]
    public async Task Parallel_member_creation_with_same_name_returns_conflict_not_500()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var clients = Enumerable.Range(0, 40).Select(_ => g.Client()).ToList();
        // Più giri con nomi diversi: basta che in uno due richieste superino insieme il controllo applicativo.
        for (var round = 0; round < 8; round++)
        {
            var name = $"Gemello {round}";
            using var start = new SemaphoreSlim(0);
            var tasks = clients.Select(async c =>
            {
                await start.WaitAsync();
                return await c.PostAsJsonAsync("/api/members", new CreateMemberRequest(name));
            }).ToList();
            start.Release(clients.Count);
            var codes = (await Task.WhenAll(tasks)).Select(r => r.StatusCode).ToList();
            Assert.All(codes, s => Assert.True(s is HttpStatusCode.Created or HttpStatusCode.Conflict, $"giro {round}: {s}"));
            Assert.Single(codes, HttpStatusCode.Created);
        }
        Assert.Equal(8, (await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!.Count);
    }

    [Theory]
    [InlineData("/api/entries?q=%00")]
    [InlineData("/api/entries?category=%00")]
    [InlineData("/api/entries?q=a%01b")]
    [InlineData("/api/audit?actor=%00")]
    [InlineData("/api/audit?entityId=%00")]
    [InlineData("/api/export/entries.csv?q=%00")]
    public async Task Control_characters_in_filters_return_400(string url)
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var res = await g.Client().GetAsync(url);
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
    }

    [Fact]
    public async Task Control_characters_and_broken_unicode_in_bodies_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var c = g.Client();

        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/members", new CreateMemberRequest("An\0na"))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PutAsJsonAsync($"/api/members/{a.Id}", new UpdateMemberRequest("B\0"))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries",
            Requests.Expense(a.Id, 100, a.Id) with { Description = "Cena\0" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries",
            Requests.Expense(a.Id, 100, a.Id) with { Category = "Cibo\0" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await app.Admin().PostAsJsonAsync("/api/admin/groups", new CreateGroupRequest("G\0"))).StatusCode);

        // Surrogato isolato scritto come escape JSON.
        var lone = new StringContent("{\"name\":\"x\\ud800y\"}", Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsync("/api/members", lone)).StatusCode);

        Assert.Single((await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
    }

    [Theory]
    [InlineData("/api/entries?page=2147483647&pageSize=500")]
    [InlineData("/api/entries?page=2147483647&pageSize=1")]
    [InlineData("/api/audit?page=2147483647&pageSize=500")]
    [InlineData("/api/entries?page=-2147483648&pageSize=-1")]
    public async Task Huge_page_numbers_do_not_overflow(string url)
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        await g.AddMemberAsync("Anna");
        var res = await g.Client().GetAsync(url);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        var items = doc.RootElement.GetProperty("items");
        Assert.Equal(JsonValueKind.Array, items.ValueKind);
        if (url.Contains("2147483647")) Assert.Equal(0, items.GetArrayLength());
    }

    [Fact]
    public async Task Income_balances_match_hand_computed_values()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");

        // Anna paga una cena da 90,00 € divisa in tre.
        await g.AddEntryAsync(Requests.Exact(EntryType.Expense, anna.Id, 9000, (anna.Id, 3000), (bruno.Id, 3000), (carla.Id, 3000)));
        // Bruno incassa 60,00 € (cauzione restituita) che spettano 20,00 € a testa.
        await g.AddEntryAsync(Requests.Exact(EntryType.Income, bruno.Id, 6000, (anna.Id, 2000), (bruno.Id, 2000), (carla.Id, 2000)));

        // Calcolo a mano:
        // Anna:  pagato  90,00; dovuto 30,00 - 20,00 = 10,00 → saldo +80,00
        // Bruno: pagato -60,00; dovuto 30,00 - 20,00 = 10,00 → saldo -70,00
        // Carla: pagato   0,00; dovuto 30,00 - 20,00 = 10,00 → saldo -10,00
        var b = (await g.BalancesAsync()).Balances.ToDictionary(x => x.MemberName);
        Assert.Equal((9000L, 1000L, 8000L), (b["Anna"].PaidCents, b["Anna"].OwedCents, b["Anna"].BalanceCents));
        Assert.Equal((-6000L, 1000L, -7000L), (b["Bruno"].PaidCents, b["Bruno"].OwedCents, b["Bruno"].BalanceCents));
        Assert.Equal((0L, 1000L, -1000L), (b["Carla"].PaidCents, b["Carla"].OwedCents, b["Carla"].BalanceCents));

        // Rimborsi suggeriti: Bruno dà 70,00 ad Anna, Carla 10,00 ad Anna.
        var s = (await g.Client().GetFromJsonAsync<List<SettlementDto>>("/api/settlements"))!;
        Assert.Equal([("Bruno", "Anna", 7000L), ("Carla", "Anna", 1000L)],
            s.Select(x => (x.FromName, x.ToName, x.AmountCents)).OrderBy(x => x.FromName));
    }

    [Fact]
    public async Task Archived_group_rejects_every_write_endpoint_with_409()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var e = await g.AddEntryAsync(Requests.Expense(anna.Id, 100, anna.Id));
        Assert.Equal(HttpStatusCode.OK, (await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(null, true))).StatusCode);

        // Tutti gli endpoint di scrittura del gruppo, letti dalla tabella delle rotte (così un endpoint nuovo non sfugge).
        var writes = app.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>()
            .Select(ep => (Route: "/" + ep.RoutePattern.RawText!.TrimStart('/'),
                Methods: ep.Metadata.GetMetadata<Microsoft.AspNetCore.Routing.HttpMethodMetadata>()?.HttpMethods ?? []))
            .Where(x => x.Route.StartsWith("/api/") && !x.Route.StartsWith("/api/admin") && !x.Route.Contains("**"))
            .SelectMany(x => x.Methods.Where(m => m is not ("GET" or "HEAD")).Select(m => (Method: m, x.Route)))
            .ToList();
        Assert.True(writes.Count >= 8, string.Join(", ", writes));

        foreach (var (method, route) in writes)
        {
            var url = route.Replace("{id:guid}", route.StartsWith("/api/members") ? anna.Id.ToString() : e.Id.ToString());
            var req = new HttpRequestMessage(new HttpMethod(method), url) { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
            var res = await g.Client().SendAsync(req);
            Assert.True(res.StatusCode == HttpStatusCode.Conflict, $"{method} {url}: {(int)res.StatusCode}");
        }

        // Niente è cambiato.
        Assert.Single((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
        Assert.Null((await g.Client().GetFromJsonAsync<EntryDto>($"/api/entries/{e.Id}"))!.DeletedAt);
    }
}
