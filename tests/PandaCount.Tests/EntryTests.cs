using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Npgsql;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

public class EntryTests
{
    [Fact]
    public async Task Equal_split_with_remainder_is_deterministic_by_name()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var carla = await g.AddMemberAsync("Carla");
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");

        var e = await g.AddEntryAsync(Requests.Expense(anna.Id, 100, carla.Id, bruno.Id, anna.Id));

        var shares = e.Shares.ToDictionary(s => s.MemberName, s => s.AmountCents);
        Assert.Equal(34, shares["Anna"]);
        Assert.Equal(33, shares["Bruno"]);
        Assert.Equal(33, shares["Carla"]);
        Assert.Equal(100, e.Shares.Sum(s => s.AmountCents));
    }

    [Fact]
    public async Task Remainder_order_is_ordinal_by_name_like_the_client()
    {
        // Con OrdinalIgnoreCase "SıLA" (ı → I) veniva prima di "SIMONE"; in ordinale "Simone" < "Sıla"
        // (U+0131 dopo 'm'), lo stesso ordine del confronto "<" di JavaScript usato nel form.
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var sila = await g.AddMemberAsync("Sıla");
        var simone = await g.AddMemberAsync("Simone");
        var e = await g.AddEntryAsync(Requests.Expense(simone.Id, 1001, sila.Id, simone.Id));
        Assert.Equal(501, e.Shares.Single(s => s.MemberId == simone.Id).AmountCents);
        Assert.Equal(500, e.Shares.Single(s => s.MemberId == sila.Id).AmountCents);

        // Maiuscole prima delle minuscole: "Zoe" < "anna".
        var anna = await g.AddMemberAsync("anna");
        var zoe = await g.AddMemberAsync("Zoe");
        var e2 = await g.AddEntryAsync(Requests.Expense(zoe.Id, 101, anna.Id, zoe.Id));
        Assert.Equal(51, e2.Shares.Single(s => s.MemberId == zoe.Id).AmountCents);
    }

    [Fact]
    public async Task Monthly_totals_cover_all_pages_and_follow_filters()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        EntryRequest On(DateOnly d, long total, EntryType type = EntryType.Expense, string description = "Spesa") =>
            Requests.Expense(a.Id, total, a.Id, b.Id) with { Date = d, Type = type, Description = description };
        // Più di una pagina (pageSize 2): il totale di novembre è a cavallo di due pagine.
        await g.AddEntryAsync(On(new DateOnly(2026, 12, 3), 1000));
        await g.AddEntryAsync(On(new DateOnly(2026, 11, 30), 200, description: "Cena"));
        await g.AddEntryAsync(On(new DateOnly(2026, 11, 10), 300));
        await g.AddEntryAsync(On(new DateOnly(2026, 11, 2), 400, description: "Cena"));
        await g.AddEntryAsync(On(new DateOnly(2026, 11, 5), 999, EntryType.Income));
        await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, b.Id, 777, (a.Id, 777L)) with { Date = new DateOnly(2026, 11, 6) });
        var deleted = await g.AddEntryAsync(On(new DateOnly(2026, 11, 7), 5000));
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/entries/{deleted.Id}")).StatusCode);
        await g.AddEntryAsync(On(new DateOnly(2025, 1, 15), 50));

        var c = g.Client();
        var totals = await c.GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals");
        Assert.Equal(
            [new MonthlyTotalDto("2026-12", 1000, 1), new MonthlyTotalDto("2026-11", 900, 3), new MonthlyTotalDto("2025-01", 50, 1)],
            totals);
        // Stessi filtri dell'elenco; i cancellati non contano nemmeno con includeDeleted.
        var cena = await c.GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals?q=cena&includeDeleted=true");
        Assert.Equal([new MonthlyTotalDto("2026-11", 600, 2)], cena);
        var range = await c.GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals?from=2026-11-05&to=2026-11-30");
        Assert.Equal([new MonthlyTotalDto("2026-11", 500, 2)], range);
        Assert.Empty((await c.GetFromJsonAsync<List<MonthlyTotalDto>>("/api/entries/monthly-totals?type=transfer"))!);
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync("/api/entries/monthly-totals?type=boh")).StatusCode);
    }

    [Fact]
    public async Task Weighted_split_stores_amounts()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var req = new EntryRequest(new DateOnly(2026, 1, 1), EntryType.Expense, "Affitto", a.Id, 1000, SplitMode.Weights,
            [new ShareInput(a.Id, Weight: 2), new ShareInput(b.Id, Weight: 1)], "Casa");
        var e = await g.AddEntryAsync(req);
        Assert.Equal(667, e.Shares.Single(s => s.MemberId == a.Id).AmountCents);
        Assert.Equal(333, e.Shares.Single(s => s.MemberId == b.Id).AmountCents);
    }

    [Fact]
    public async Task Balances_sum_to_zero_and_follow_type_convention()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");

        // Spesa: Anna paga 30,00 per tutti e tre → Anna +20, Bruno -10, Carla -10.
        await g.AddEntryAsync(Requests.Expense(anna.Id, 3000, anna.Id, bruno.Id, carla.Id));
        // Trasferimento: Bruno dà 10,00 ad Anna → Bruno torna a 0, Anna +10.
        await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, bruno.Id, 1000, (anna.Id, 1000)));
        // Entrata: Carla riceve 6,00 che spettano metà a lei e metà ad Anna → Carla -3, Anna +3.
        await g.AddEntryAsync(Requests.Exact(EntryType.Income, carla.Id, 600, (anna.Id, 300), (carla.Id, 300)));

        var b = (await g.BalancesAsync()).Balances.ToDictionary(x => x.MemberName, x => x.BalanceCents);
        Assert.Equal(1300, b["Anna"]);
        Assert.Equal(0, b["Bruno"]);
        Assert.Equal(-1300, b["Carla"]);
        Assert.Equal(0, b.Values.Sum());
    }

    [Fact]
    public async Task Settlements_recorded_as_transfers_zero_balances()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var m = new List<MemberDto>();
        foreach (var n in new[] { "Anna", "Bruno", "Carla", "Dario", "Elena" }) m.Add(await g.AddMemberAsync(n));
        await g.AddEntryAsync(Requests.Expense(m[0].Id, 10001, m.Select(x => x.Id).ToArray()));
        await g.AddEntryAsync(Requests.Expense(m[1].Id, 3333, m[0].Id, m[2].Id, m[3].Id));
        await g.AddEntryAsync(Requests.Expense(m[4].Id, 777, m[1].Id, m[4].Id));

        var settlements = await g.Client().GetFromJsonAsync<List<SettlementDto>>("/api/settlements");
        Assert.NotEmpty(settlements!);
        foreach (var s in settlements!)
            await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, s.FromMemberId, s.AmountCents, (s.ToMemberId, s.AmountCents)));

        var balances = await g.BalancesAsync();
        Assert.All(balances.Balances, x => Assert.Equal(0, x.BalanceCents));
        Assert.Empty((await g.Client().GetFromJsonAsync<List<SettlementDto>>("/api/settlements"))!);
    }

    [Fact]
    public async Task Shares_not_matching_total_return_validation_problem()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var res = await g.Client().PostAsJsonAsync("/api/entries",
            Requests.Exact(EntryType.Expense, a.Id, 1000, (a.Id, 500), (b.Id, 499)));
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Equal("application/problem+json", res.Content.Headers.ContentType?.MediaType);
        var problem = await res.Content.ReadFromJsonAsync<JsonElement>();
        var msg = problem.GetProperty("errors").GetProperty("shares")[0].GetString();
        Assert.Contains("diversa dal totale", msg);
        Assert.False(problem.TryGetProperty("exception", out _));
        Assert.Equal(0, (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
    }

    [Fact]
    public async Task Invalid_requests_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var c = g.Client();
        // Pagante di un altro gruppo / inesistente
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries", Requests.Expense(Guid.NewGuid(), 100, a.Id))).StatusCode);
        // Tipo sconosciuto e campi mancanti: JSON non valido per il contratto
        var raw = new StringContent("{\"date\":\"2026-01-01\",\"type\":\"boh\"}", System.Text.Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsync("/api/entries", raw)).StatusCode);
        // Descrizione troppo lunga
        var longDesc = Requests.Expense(a.Id, 100, a.Id) with { Description = new string('x', 501) };
        Assert.Equal(HttpStatusCode.BadRequest, (await c.PostAsJsonAsync("/api/entries", longDesc)).StatusCode);
        // Nome membro duplicato
        Assert.Equal(HttpStatusCode.Conflict, (await c.PostAsJsonAsync("/api/members", new CreateMemberRequest("Anna"))).StatusCode);
    }

    [Fact]
    public async Task List_filters_and_paginates()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        for (var i = 1; i <= 5; i++)
            await g.AddEntryAsync(Requests.Expense(a.Id, 100 * i, a.Id) with { Date = new DateOnly(2026, 1, i), Description = $"Gelato {i} 🍦" });
        await g.AddEntryAsync(Requests.Expense(b.Id, 900, b.Id) with { Date = new DateOnly(2026, 2, 1), Description = "Treno", Category = "Viaggi" });

        var c = g.Client();
        var page = await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?pageSize=2&page=2");
        Assert.Equal(6, page!.TotalCount);
        Assert.Equal(2, page.Items.Count);
        Assert.Equal(5, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?q=gelato"))!.TotalCount);
        Assert.Equal(1, (await c.GetFromJsonAsync<PagedResult<EntryDto>>($"/api/entries?memberId={b.Id}"))!.TotalCount);
        Assert.Equal(2, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?from=2026-01-04&to=2026-01-31"))!.TotalCount);
        Assert.Equal(1, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?category=Viaggi"))!.TotalCount);
        Assert.Equal(500, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?pageSize=100000"))!.PageSize);
        Assert.Equal(["Viaggi"], (await c.GetFromJsonAsync<List<string>>("/api/entries/categories"))!);
    }

    [Fact]
    public async Task Audit_is_written_for_create_update_delete_restore()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var asAnna = g.Client(anna.Id);

        var e = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id), actor: anna.Id);
        var upd = await asAnna.PutAsJsonAsync($"/api/entries/{e.Id}", Requests.Expense(anna.Id, 1200, anna.Id, bruno.Id) with { Description = "Cena 🍝" });
        Assert.Equal(HttpStatusCode.OK, upd.StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/entries/{e.Id}")).StatusCode);
        Assert.Empty((await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items);
        Assert.Equal(0, (await g.BalancesAsync()).Balances.Sum(b => Math.Abs(b.BalanceCents)));
        Assert.Equal(HttpStatusCode.OK, (await asAnna.PostAsync($"/api/entries/{e.Id}/restore", null)).StatusCode);

        var history = await g.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{e.Id}/history");
        Assert.NotNull(history);
        Assert.Equal([AuditAction.Created, AuditAction.Updated, AuditAction.Deleted, AuditAction.Restored], history.Select(h => h.Action));
        Assert.Equal("Anna", history[0].Actor);
        Assert.Equal(anna.Id, history[0].ActorMemberId);
        Assert.Equal(RequestActorAnonymous, history[2].Actor);
        Assert.Null(history[0].Before);
        Assert.Equal(1000, history[1].Before!.Value.GetProperty("totalCents").GetInt64());
        Assert.Equal(1200, history[1].After!.Value.GetProperty("totalCents").GetInt64());
        Assert.Equal("Cena 🍝", history[1].After!.Value.GetProperty("description").GetString());
        Assert.True(history[2].After!.Value.GetProperty("deletedAt").ValueKind == JsonValueKind.String);

        var audit = await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=entry&actor=Anna");
        Assert.Equal(3, audit!.TotalCount);
        var memberEvents = await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=member");
        Assert.Equal(2, memberEvents!.TotalCount);
    }

    private const string RequestActorAnonymous = "anonimo";

    [Fact]
    public async Task Audit_table_rejects_update_delete_and_truncate()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        await g.AddMemberAsync("Anna");

        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        foreach (var sql in new[] { "UPDATE audit_events SET actor = 'x'", "DELETE FROM audit_events", "TRUNCATE audit_events" })
        {
            await using var cmd = new NpgsqlCommand(sql, conn);
            var ex = await Assert.ThrowsAsync<PostgresException>(() => cmd.ExecuteNonQueryAsync());
            Assert.Contains("append-only", ex.MessageText);
        }
        await using var count = new NpgsqlCommand("SELECT count(*) FROM audit_events", conn);
        Assert.True((long)(await count.ExecuteScalarAsync())! >= 2L);
    }

    [Fact]
    public async Task Member_with_entries_cannot_be_deleted_but_can_be_archived_and_renamed()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var unused = await g.AddMemberAsync("Zeno");
        await g.AddEntryAsync(Requests.Expense(a.Id, 100, b.Id));
        var c = g.Client();
        Assert.Equal(HttpStatusCode.Conflict, (await c.DeleteAsync($"/api/members/{b.Id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/members/{unused.Id}")).StatusCode);
        var res = await c.PutAsJsonAsync($"/api/members/{b.Id}", new UpdateMemberRequest("Bruno B.", true));
        var updated = await res.Content.ReadFromJsonAsync<MemberDto>();
        Assert.True(updated!.IsArchived);
        Assert.Equal("Bruno B.", updated.Name);
        Assert.Single((await c.GetFromJsonAsync<List<MemberDto>>("/api/members?includeArchived=false"))!);
    }

    [Fact]
    public async Task Archived_group_is_read_only()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        await g.AddMemberAsync("Anna");
        var arch = await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(null, true));
        Assert.Equal(HttpStatusCode.OK, arch.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await g.Client().PostAsJsonAsync("/api/members", new CreateMemberRequest("Bruno"))).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await g.Client().GetAsync("/api/members")).StatusCode);
        Assert.True((await g.Client().GetFromJsonAsync<MeDto>("/api/me"))!.Group.IsArchived);
    }
}
