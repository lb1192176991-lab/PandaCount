using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using PandaCount.Api.Data;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>Concorrenza ottimistica sui movimenti: <c>version</c>, <c>expectedVersion</c> e 409 <c>entry_conflict</c>.</summary>
public class EntryConcurrencyTests
{
    private static async Task<(string? Code, int? CurrentVersion)> ConflictAsync(HttpResponseMessage res)
    {
        Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
        Assert.Equal("application/problem+json", res.Content.Headers.ContentType?.MediaType);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        var root = doc.RootElement;
        return (root.TryGetProperty("code", out var code) ? code.GetString() : null,
            root.TryGetProperty("currentVersion", out var v) ? v.GetInt32() : null);
    }

    private static async Task<(TestGroup Group, MemberDto Anna, MemberDto Bruno, EntryDto Entry)> SetupAsync(TestApp app)
    {
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var entry = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        return (g, anna, bruno, entry);
    }

    [Fact]
    public async Task Version_starts_at_one_and_grows_on_update_delete_and_restore()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var c = g.Client();
        Assert.Equal(1, entry.Version);

        var updated = await (await c.PutAsJsonAsync($"/api/entries/{entry.Id}", Requests.Expense(anna.Id, 2000, anna.Id, bruno.Id)))
            .Content.ReadFromJsonAsync<EntryDto>();
        Assert.Equal(2, updated!.Version);

        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/entries/{entry.Id}")).StatusCode);
        Assert.Equal(3, (await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}"))!.Version);
        // Eliminare di nuovo non cambia nulla: nessun evento, nessuna versione nuova.
        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/entries/{entry.Id}")).StatusCode);
        Assert.Equal(3, (await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}"))!.Version);

        var restored = await (await c.PostAsync($"/api/entries/{entry.Id}/restore", null)).Content.ReadFromJsonAsync<EntryDto>();
        Assert.Equal(4, restored!.Version);

        // Gli snapshot dello storico portano la versione prima e dopo.
        var history = await c.GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{entry.Id}/history");
        Assert.Equal([AuditAction.Created, AuditAction.Updated, AuditAction.Deleted, AuditAction.Restored], history!.Select(h => h.Action));
        Assert.Equal(1, history![0].After!.Value.GetProperty("version").GetInt32());
        Assert.Equal([(1, 2), (2, 3), (3, 4)], history.Skip(1).Select(h =>
            (h.Before!.Value.GetProperty("version").GetInt32(), h.After!.Value.GetProperty("version").GetInt32())));
    }

    [Fact]
    public async Task Update_with_right_expected_version_succeeds()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var res = await g.Client().PutAsJsonAsync($"/api/entries/{entry.Id}",
            Requests.Expense(anna.Id, 1500, anna.Id, bruno.Id) with { ExpectedVersion = 1 });
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var dto = await res.Content.ReadFromJsonAsync<EntryDto>();
        Assert.Equal(2, dto!.Version);
        Assert.Equal(1500, dto.TotalCents);
    }

    [Fact]
    public async Task Update_with_stale_expected_version_is_a_conflict_with_code_and_current_version()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var c = g.Client();
        // Qualcun altro modifica il movimento: la versione letta (1) non è più quella attuale.
        (await c.PutAsJsonAsync($"/api/entries/{entry.Id}", Requests.Expense(anna.Id, 1500, anna.Id, bruno.Id))).EnsureSuccessStatusCode();

        var stale = await c.PutAsJsonAsync($"/api/entries/{entry.Id}",
            Requests.Expense(anna.Id, 9999, anna.Id, bruno.Id) with { ExpectedVersion = 1 });
        Assert.Equal((ProblemCodes.EntryConflict, 2), await ConflictAsync(stale));

        // Nulla è cambiato e nello storico non c'è un evento in più.
        var current = await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}");
        Assert.Equal(1500, current!.TotalCents);
        Assert.Equal(2, current.Version);
        Assert.Equal(2, (await c.GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{entry.Id}/history"))!.Count);

        // Anche una versione "dal futuro" è un conflitto.
        var future = await c.PutAsJsonAsync($"/api/entries/{entry.Id}",
            Requests.Expense(anna.Id, 9999, anna.Id, bruno.Id) with { ExpectedVersion = 7 });
        Assert.Equal((ProblemCodes.EntryConflict, 2), await ConflictAsync(future));
    }

    [Fact]
    public async Task Update_without_expected_version_behaves_as_before()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var c = g.Client();
        for (var i = 1; i <= 3; i++)
        {
            var res = await c.PutAsJsonAsync($"/api/entries/{entry.Id}", Requests.Expense(anna.Id, 1000 + i, anna.Id, bruno.Id));
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            Assert.Equal(i + 1, (await res.Content.ReadFromJsonAsync<EntryDto>())!.Version);
        }
        // Il corpo senza il campo (client vecchi) è valido.
        var json = JsonSerializer.Serialize(Requests.Expense(anna.Id, 500, anna.Id), new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.DoesNotContain("expectedVersion\":1", json);
        var old = await c.PutAsync($"/api/entries/{entry.Id}", new StringContent(
            $$"""{"date":"2026-12-01","type":"expense","description":"Vecchio client","paidById":"{{anna.Id}}","totalCents":500,"splitMode":"equal","shares":[{"memberId":"{{anna.Id}}"}]}""",
            System.Text.Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.OK, old.StatusCode);
    }

    [Fact]
    public async Task Delete_with_expected_version()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var c = g.Client();
        (await c.PutAsJsonAsync($"/api/entries/{entry.Id}", Requests.Expense(anna.Id, 1500, anna.Id, bruno.Id))).EnsureSuccessStatusCode();

        var stale = await c.DeleteAsync($"/api/entries/{entry.Id}?expectedVersion=1");
        Assert.Equal((ProblemCodes.EntryConflict, 2), await ConflictAsync(stale));
        Assert.Null((await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}"))!.DeletedAt);

        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/entries/{entry.Id}?expectedVersion=2")).StatusCode);
        var deleted = await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}");
        Assert.NotNull(deleted!.DeletedAt);
        Assert.Equal(3, deleted.Version);

        // Già eliminato: con la versione attuale resta idempotente, con una vecchia è un conflitto.
        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/entries/{entry.Id}?expectedVersion=3")).StatusCode);
        Assert.Equal((ProblemCodes.EntryConflict, 3), await ConflictAsync(await c.DeleteAsync($"/api/entries/{entry.Id}?expectedVersion=2")));
        Assert.Equal(HttpStatusCode.BadRequest, (await c.DeleteAsync($"/api/entries/{entry.Id}?expectedVersion=boh")).StatusCode);
    }

    [Fact]
    public async Task Parallel_updates_with_the_same_expected_version_let_only_one_through()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            g.Client().PutAsJsonAsync($"/api/entries/{entry.Id}",
                Requests.Expense(anna.Id, 2000 + i, anna.Id, bruno.Id) with { ExpectedVersion = 1 })));

        Assert.Single(responses, r => r.StatusCode == HttpStatusCode.OK);
        foreach (var r in responses.Where(r => r.StatusCode != HttpStatusCode.OK))
            Assert.Equal(ProblemCodes.EntryConflict, (await ConflictAsync(r)).Code);

        var c = g.Client();
        Assert.Equal(2, (await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}"))!.Version);
        Assert.Equal(1, (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=updated"))!.TotalCount);
    }

    [Fact]
    public async Task Parallel_updates_without_expected_version_never_lose_a_version()
    {
        await using var app = new TestApp();
        var (g, anna, bruno, entry) = await SetupAsync(app);
        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            g.Client().PutAsJsonAsync($"/api/entries/{entry.Id}", Requests.Expense(anna.Id, 3000 + i, anna.Id, bruno.Id))));

        // Chi perde una gara vera riceve 409 entry_conflict (mai un 500); ogni modifica riuscita vale una versione e un evento.
        var ok = responses.Count(r => r.StatusCode == HttpStatusCode.OK);
        Assert.True(ok >= 1);
        foreach (var r in responses.Where(r => r.StatusCode != HttpStatusCode.OK))
            Assert.Equal(ProblemCodes.EntryConflict, (await ConflictAsync(r)).Code);
        var c = g.Client();
        Assert.Equal(1 + ok, (await c.GetFromJsonAsync<EntryDto>($"/api/entries/{entry.Id}"))!.Version);
        Assert.Equal(ok, (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=updated"))!.TotalCount);
    }

    [Fact]
    public async Task Version_is_a_database_concurrency_token()
    {
        await using var app = new TestApp();
        var (_, _, _, entry) = await SetupAsync(app);

        // Due unità di lavoro leggono la stessa versione: la seconda che salva trova la riga cambiata.
        using var scope1 = app.Services.CreateScope();
        using var scope2 = app.Services.CreateScope();
        var db1 = scope1.ServiceProvider.GetRequiredService<PandaCountDbContext>();
        var db2 = scope2.ServiceProvider.GetRequiredService<PandaCountDbContext>();
        var first = await db1.Entries.IgnoreQueryFilters().SingleAsync(e => e.Id == entry.Id);
        var second = await db2.Entries.IgnoreQueryFilters().SingleAsync(e => e.Id == entry.Id);

        first.Description = "Primo";
        first.Version++;
        await db1.SaveChangesAsync();

        second.Description = "Secondo";
        second.Version++;
        await Assert.ThrowsAsync<DbUpdateConcurrencyException>(() => db2.SaveChangesAsync());

        db1.ChangeTracker.Clear();
        var stored = await db1.Entries.IgnoreQueryFilters().AsNoTracking().SingleAsync(e => e.Id == entry.Id);
        Assert.Equal("Primo", stored.Description);
        Assert.Equal(2, stored.Version);
    }
}
