using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;
using static PandaCount.Tests.Infrastructure.Http;

namespace PandaCount.Tests;

/// <summary>
/// Creazione idempotente dei movimenti (header Idempotency-Key): un movimento inserito offline e inviato più volte
/// (risposta persa, app chiusa a metà, due schede) esiste una volta sola.
/// </summary>
public class IdempotencyTests
{
    private static Task<HttpResponseMessage> PostAsync(HttpClient c, EntryRequest req, string? key)
    {
        var msg = new HttpRequestMessage(HttpMethod.Post, "/api/entries") { Content = JsonContent.Create(req) };
        if (key is not null) msg.Headers.Add(PandaCountHeaders.IdempotencyKey, key);
        return c.SendAsync(msg);
    }

    private static async Task<List<EntryDto>> EntriesAsync(TestGroup g) =>
        (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?pageSize=500&includeDeleted=true"))!.Items.ToList();

    private static async Task<(TestGroup Group, MemberDto Anna, MemberDto Bruno)> GroupAsync(TestApp app)
    {
        var g = await app.CreateGroupAsync();
        return (g, await g.AddMemberAsync("Anna"), await g.AddMemberAsync("Bruno"));
    }

    [Fact]
    public async Task Same_key_twice_creates_one_entry_and_returns_the_same_response()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var req = Requests.Expense(anna.Id, 1001, anna.Id, bruno.Id);

        var first = await PostAsync(g.Client(anna.Id), req, key);
        var second = await PostAsync(g.Client(anna.Id), req, key);

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.Created, second.StatusCode);
        Assert.False(first.Headers.Contains(PandaCountHeaders.IdempotentReplayed));
        Assert.Equal("true", second.Headers.GetValues(PandaCountHeaders.IdempotentReplayed).Single());
        Assert.Equal(first.Headers.Location, second.Headers.Location);
        var a = (await first.Content.ReadFromJsonAsync<EntryDto>())!;
        var b = (await second.Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Equal(JsonSerializer.Serialize(a), JsonSerializer.Serialize(b));

        Assert.Single(await EntriesAsync(g));
        // Un solo evento "aggiunto" nello storico: la ripetizione non scrive nulla.
        Assert.Single(await AuditAsync(g), e => e.EntityType == AuditEntityType.Entry);
        Assert.Equal(1001, (await g.BalancesAsync()).Balances.Sum(x => x.PaidCents));
    }

    [Fact]
    public async Task Without_a_key_every_request_creates_an_entry()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var req = Requests.Expense(anna.Id, 500, anna.Id, bruno.Id);
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), req, null)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), req, null)).StatusCode);
        Assert.Equal(2, (await EntriesAsync(g)).Count);
    }

    [Fact]
    public async Task Same_key_with_different_data_is_422_with_the_existing_entry()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var req = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id);
        var created = (await (await PostAsync(g.Client(), req, key)).Content.ReadFromJsonAsync<EntryDto>())!;

        var res = await PostAsync(g.Client(), req with { Description = "Cena (corretta)" }, key);

        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        var problem = await ProblemAsync(res);
        Assert.Equal(ProblemCodes.IdempotencyKeyReused, problem.GetProperty("code").GetString());
        Assert.Equal(created.Id, problem.GetProperty(ProblemCodes.EntryIdExtension).GetGuid());
        Assert.Equal(1, problem.GetProperty(ProblemCodes.CurrentVersionExtension).GetInt32());
        Assert.Single(await EntriesAsync(g));
    }

    [Fact]
    public async Task Expected_version_and_trailing_zeros_of_the_rate_do_not_change_the_request()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var req = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id) with { OriginalCurrency = "USD", ExchangeRate = 0.92m };
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), req, key)).StatusCode);

        var again = await PostAsync(g.Client(), req with { ExchangeRate = 0.92000m, ExpectedVersion = 7 }, key);

        Assert.Equal(HttpStatusCode.Created, again.StatusCode);
        Assert.True(again.Headers.Contains(PandaCountHeaders.IdempotentReplayed));
        Assert.Single(await EntriesAsync(g));
    }

    [Fact]
    public async Task Replay_returns_the_entry_as_it_is_now_even_if_edited_deleted_or_no_longer_valid()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var req = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id) with { OriginalCurrency = "USD", ExchangeRate = 0.9m };
        var created = (await (await PostAsync(g.Client(), req, key)).Content.ReadFromJsonAsync<EntryDto>())!;

        // Modificato da qualcun altro: la ripetizione restituisce la versione attuale, non ne crea un altro.
        var edit = await g.Client().PutAsJsonAsync($"/api/entries/{created.Id}", req with { Description = "Cena", ExpectedVersion = 1 });
        Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
        var replay = await PostAsync(g.Client(), req, key);
        Assert.Equal(HttpStatusCode.Created, replay.StatusCode);
        var now = (await replay.Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Equal(created.Id, now.Id);
        Assert.Equal(2, now.Version);
        Assert.Equal("Cena", now.Description);

        // Eliminato: la ripetizione non lo fa tornare e non ne crea uno nuovo.
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/entries/{created.Id}")).StatusCode);
        var deleted = (await (await PostAsync(g.Client(), req, key)).Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.NotNull(deleted.DeletedAt);
        Assert.Single(await EntriesAsync(g));

        // La chiave si controlla prima della validazione: con un membro archiviato e la valuta del gruppo cambiata
        // nel frattempo la richiesta di allora risponde ancora con il suo movimento.
        Assert.Equal(HttpStatusCode.OK, (await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Currency: "GBP"))).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), req, key)).StatusCode);
        Assert.Single(await EntriesAsync(g));
    }

    [Fact]
    public async Task Replay_comes_before_validation()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var carla = await g.AddMemberAsync("Carla");
        var key = Guid.NewGuid().ToString();
        // Movimento senza Carla: dopo l'invio Carla viene eliminata. La stessa richiesta con Carla tra le quote
        // sarebbe ora non valida (400), ma la ripetizione di quella eseguita non lo è.
        var req = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id, carla.Id);
        var created = (await (await PostAsync(g.Client(), req, key)).Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/entries/{created.Id}")).StatusCode);
        var edit = await g.Client().PutAsJsonAsync($"/api/entries/{created.Id}", Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        Assert.Equal(HttpStatusCode.Conflict, edit.StatusCode); // eliminato: va ripristinato prima
        Assert.Equal(HttpStatusCode.OK, (await g.Client().PostAsync($"/api/entries/{created.Id}/restore", null)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await g.Client().PutAsJsonAsync($"/api/entries/{created.Id}", Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/members/{carla.Id}")).StatusCode);

        var replay = await PostAsync(g.Client(), req, key);

        Assert.Equal(HttpStatusCode.Created, replay.StatusCode);
        Assert.Equal(created.Id, (await replay.Content.ReadFromJsonAsync<EntryDto>())!.Id);
        // Senza chiave la stessa richiesta è rifiutata: Carla non c'è più.
        Assert.Equal(HttpStatusCode.BadRequest, (await PostAsync(g.Client(), req, null)).StatusCode);
    }

    [Fact]
    public async Task A_failed_validation_does_not_use_up_the_key()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var bad = Requests.Expense(anna.Id, 1000, anna.Id, Guid.NewGuid());

        var res = await PostAsync(g.Client(), bad, key);
        Assert.Contains("non fa parte del gruppo", await ValidationMessagesAsync(res));

        var fixedReq = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id);
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), fixedReq, key)).StatusCode);
        Assert.Single(await EntriesAsync(g));
    }

    [Fact]
    public async Task The_key_is_per_group()
    {
        await using var app = new TestApp();
        var (g1, a1, _) = await GroupAsync(app);
        var (g2, a2, _) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();

        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g1.Client(), Requests.Expense(a1.Id, 100, a1.Id), key)).StatusCode);
        var other = await PostAsync(g2.Client(), Requests.Expense(a2.Id, 100, a2.Id), key);

        // Nell'altro gruppo la stessa chiave crea un movimento suo, senza dire nulla del primo.
        Assert.Equal(HttpStatusCode.Created, other.StatusCode);
        Assert.False(other.Headers.Contains(PandaCountHeaders.IdempotentReplayed));
        Assert.Single(await EntriesAsync(g1));
        Assert.Single(await EntriesAsync(g2));
    }

    [Theory]
    [InlineData("non-un-uuid")]
    [InlineData("00000000-0000-0000-0000-000000000000")]
    public async Task A_key_that_is_not_a_uuid_is_rejected(string key)
    {
        await using var app = new TestApp();
        var (g, anna, _) = await GroupAsync(app);
        var res = await PostAsync(g.Client(), Requests.Expense(anna.Id, 100, anna.Id), key);
        Assert.Contains("Idempotency-Key", (await ValidationErrorsAsync(res)).Keys);
        Assert.Empty(await EntriesAsync(g));
    }

    [Fact]
    public async Task Concurrent_requests_with_the_same_key_create_one_entry()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        var req = Requests.Expense(anna.Id, 999, anna.Id, bruno.Id);

        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => PostAsync(g.Client(), req, key)));

        Assert.All(responses, r => Assert.Equal(HttpStatusCode.Created, r.StatusCode));
        var ids = await Task.WhenAll(responses.Select(async r => (await r.Content.ReadFromJsonAsync<EntryDto>())!.Id));
        Assert.Single(ids.Distinct());
        Assert.Single(await EntriesAsync(g));
        Assert.Single(await AuditAsync(g), e => e.EntityType == AuditEntityType.Entry);
    }

    [Fact]
    public async Task Keys_stay_out_of_the_backup_and_an_old_backup_is_still_restorable()
    {
        await using var app = new TestApp();
        var (g, anna, bruno) = await GroupAsync(app);
        var key = Guid.NewGuid().ToString();
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(g.Client(), Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id), key)).StatusCode);

        var backup = await (await app.Admin().GetAsync($"/api/admin/groups/{g.Id}/backup")).Content.ReadAsStringAsync();
        Assert.DoesNotContain(key, backup);
        Assert.DoesNotContain("idempotency", backup, StringComparison.OrdinalIgnoreCase);

        // Backup scritto prima delle chiavi di idempotenza (stesso formato, senza i campi nuovi).
        var groupId = Guid.NewGuid();
        var payerId = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var old = $$"""
            {
              "format": "pandacount-backup", "formatVersion": 1, "exportedAt": "2026-12-01T10:00:00Z",
              "group": { "id": "{{groupId}}", "name": "Vecchio backup", "currency": "EUR", "createdAt": "2026-11-01T10:00:00Z", "archivedAt": null },
              "members": [ { "id": "{{payerId}}", "name": "Anna", "createdAt": "2026-11-01T10:00:00Z", "archivedAt": null } ],
              "memberKeys": [],
              "entries": [ {
                "id": "{{entryId}}", "date": "2026-11-02", "type": "expense", "description": "Cena", "category": null,
                "paidById": "{{payerId}}", "totalCents": 1000, "originalCurrency": null, "originalTotalCents": null, "exchangeRate": null,
                "version": 1, "createdAt": "2026-11-02T20:00:00Z", "updatedAt": "2026-11-02T20:00:00Z", "deletedAt": null,
                "shares": [ { "memberId": "{{payerId}}", "amountCents": 1000, "originalAmountCents": null } ]
              } ],
              "auditEvents": []
            }
            """;
        var res = await app.Admin().PostAsync("/api/admin/groups/restore", Json(old));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var restored = (await res.Content.ReadFromJsonAsync<RestoreGroupResultDto>())!;
        var rg = new TestGroup(app, restored.Group.Id, restored.Link.AccessToken);

        // Nel gruppo ripristinato le chiavi funzionano come in ogni altro gruppo.
        var req = Requests.Expense(payerId, 500, payerId);
        Assert.Equal(HttpStatusCode.Created, (await PostAsync(rg.Client(), req, key)).StatusCode);
        Assert.True((await PostAsync(rg.Client(), req, key)).Headers.Contains(PandaCountHeaders.IdempotentReplayed));
        Assert.Equal(2, (await EntriesAsync(rg)).Count);
    }
}
