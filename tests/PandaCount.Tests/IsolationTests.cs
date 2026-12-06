using System.Net;
using System.Net.Http.Json;
using System.Text;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>
/// Isolamento tra gruppi: con il token del gruppo B, gli id del gruppo A rispondono 404
/// (mai 403 né dati) su ogni endpoint, e gli elenchi non mostrano nulla di A.
/// </summary>
public class IsolationTests
{
    private sealed record Setup(TestApp App, TestGroup A, TestGroup B, MemberDto AnnaA, MemberDto BrunoA, EntryDto EntryA, MemberDto CarlaB);

    private static async Task<Setup> CreateAsync()
    {
        var app = new TestApp();
        var a = await app.CreateGroupAsync("Gruppo A");
        var b = await app.CreateGroupAsync("Gruppo B");
        var anna = await a.AddMemberAsync("Anna");
        var bruno = await a.AddMemberAsync("Bruno");
        var entry = await a.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        var carla = await b.AddMemberAsync("Carla");
        return new Setup(app, a, b, anna, bruno, entry, carla);
    }

    [Fact]
    public async Task Monthly_totals_are_limited_to_the_group()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        await s.B.AddEntryAsync(Requests.Expense(s.CarlaB.Id, 250, s.CarlaB.Id));
        var a = await s.A.Client().GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals");
        var b = await s.B.Client().GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals");
        Assert.Equal([new MonthlyTotalDto("2026-12", 1000, 1)], a);
        Assert.Equal([new MonthlyTotalDto("2026-12", 250, 1)], b);
        // Un membro di un altro gruppo come filtro non rivela nulla.
        Assert.Empty((await s.B.Client().GetFromJsonAsync<List<MonthlyTotalDto>>($"/api/entries/monthly-totals?memberId={s.AnnaA.Id}"))!);
        Assert.Equal(HttpStatusCode.Unauthorized, (await s.App.Anonymous().GetAsync("/api/entries/monthly-totals")).StatusCode);
    }

    [Fact]
    public async Task Entry_endpoints_return_404_for_other_group_ids()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var c = s.B.Client();
        var id = s.EntryA.Id;
        var update = Requests.Expense(s.CarlaB.Id, 100, s.CarlaB.Id);

        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync($"/api/entries/{id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.PutAsJsonAsync($"/api/entries/{id}", update)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.DeleteAsync($"/api/entries/{id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.PostAsync($"/api/entries/{id}/restore", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync($"/api/entries/{id}/history")).StatusCode);

        // Il movimento di A è intatto.
        var stillThere = await s.A.Client().GetFromJsonAsync<EntryDto>($"/api/entries/{id}");
        Assert.Null(stillThere!.DeletedAt);
        Assert.Equal(1000, stillThere.TotalCents);
    }

    [Fact]
    public async Task Members_of_other_group_cannot_be_read_changed_or_used()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var c = s.B.Client();
        var id = s.AnnaA.Id;

        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync($"/api/members/{id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.PutAsJsonAsync($"/api/members/{id}", new UpdateMemberRequest("X", null))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.DeleteAsync($"/api/members/{id}")).StatusCode);
        // Usare un membro di A come pagante o quota in B è un errore di validazione, non un accesso.
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries", Requests.Expense(id, 100, s.CarlaB.Id))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries", Requests.Expense(s.CarlaB.Id, 100, id))).StatusCode);
        // Membro di A nell'header X-PandaCount-Member con il token di B.
        Assert.Equal(HttpStatusCode.BadRequest, (await s.B.Client(id).GetAsync("/api/me")).StatusCode);
        // Lo stesso nome può esistere in gruppi diversi.
        Assert.Equal(HttpStatusCode.Created, (await c.PostAsJsonAsync("/api/members", new CreateMemberRequest("Anna"))).StatusCode);
    }

    [Fact]
    public async Task Lists_balances_audit_and_exports_show_only_own_group()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var c = s.B.Client();

        Assert.Equal(["Carla"], (await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!.Select(m => m.Name));
        Assert.Equal(0, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?includeDeleted=true"))!.TotalCount);
        Assert.Equal(0, (await c.GetFromJsonAsync<PagedResult<EntryDto>>($"/api/entries?memberId={s.AnnaA.Id}"))!.TotalCount);
        Assert.Equal(["Carla"], (await s.B.BalancesAsync()).Balances.Select(b => b.MemberName));
        Assert.Empty((await c.GetFromJsonAsync<List<SettlementDto>>("/api/settlements"))!);
        Assert.Empty((await c.GetFromJsonAsync<List<string>>("/api/entries/categories"))!);

        var audit = await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=500");
        Assert.DoesNotContain(audit!.Items, e => e.EntityId == s.EntryA.Id.ToString() || e.EntityId == s.AnnaA.Id.ToString());
        Assert.Equal(0, (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>($"/api/audit?entityId={s.EntryA.Id}"))!.TotalCount);

        Assert.Equal("[]", (await c.GetStringAsync("/api/export/entries.json?includeDeleted=true")).Trim());
        Assert.DoesNotContain("Anna", await c.GetStringAsync("/api/export/entries.csv"));
        Assert.DoesNotContain(s.EntryA.Id.ToString(), await c.GetStringAsync("/api/export/audit.json"));
        Assert.DoesNotContain("Anna", await c.GetStringAsync("/api/export/audit.csv"));

        Assert.Equal("Gruppo B", (await c.GetFromJsonAsync<MeDto>("/api/me"))!.Group.Name);
    }

    [Fact]
    public async Task Import_goes_to_token_group_and_duplicates_are_per_group()
    {
        var s = await CreateAsync();
        await using var _ = s.App;
        var json = await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "Fixtures", "sintetico.json"));
        StringContent Body() => new(json, Encoding.UTF8, "application/json");

        var ra = await (await s.A.Client().PostAsync("/api/import/tricount", Body())).Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.Equal(10, ra!.EntriesToImport);
        // Anna esiste già in A: non è un membro nuovo per A, ma lo è per B.
        Assert.DoesNotContain("Anna", ra.NewMembers);

        var rb = await (await s.B.Client().PostAsync("/api/import/tricount", Body())).Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.Equal(10, rb!.EntriesToImport);
        Assert.Equal(0, rb.Duplicates);
        Assert.Contains("Anna", rb.NewMembers);

        Assert.Equal(11, (await s.A.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
        Assert.Equal(10, (await s.B.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
    }
}
