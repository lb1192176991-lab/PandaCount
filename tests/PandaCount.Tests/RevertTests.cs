using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Npgsql;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>
/// Annullamento delle modifiche: lo storico resta append-only, annullare è una modifica nuova (azione reverted)
/// che riapplica lo snapshot "before" dell'evento.
/// </summary>
public class RevertTests
{
    private static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    /// <summary>Eventi del gruppo, dal più recente.</summary>
    private static async Task<List<AuditEventDto>> EventsAsync(TestGroup g, string query = "") =>
        (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=500" + query))!.Items.ToList();

    private static async Task<AuditEventDto> LastEventAsync(TestGroup g, AuditEntityType type, AuditAction action, string? entityId = null) =>
        (await EventsAsync(g)).First(e => e.EntityType == type && e.Action == action && (entityId is null || e.EntityId == entityId));

    private static Task<HttpResponseMessage> RevertAsync(HttpClient c, long eventId) =>
        c.PostAsync($"/api/audit/{eventId}/revert", null);

    private static async Task<RevertResultDto> RevertOkAsync(HttpClient c, long eventId)
    {
        var res = await RevertAsync(c, eventId);
        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}: {await res.Content.ReadAsStringAsync()}");
        return (await res.Content.ReadFromJsonAsync<RevertResultDto>())!;
    }

    private static async Task<string> TitleAsync(HttpResponseMessage res) =>
        (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("title").GetString()!;

    private static async Task AssertConflictAsync(HttpResponseMessage res, string expectedInTitle)
    {
        Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
        Assert.Contains(expectedInTitle, await TitleAsync(res));
    }

    private static async Task<EntryDto> GetEntryAsync(TestGroup g, Guid id) =>
        (await g.Client().GetFromJsonAsync<EntryDto>($"/api/entries/{id}"))!;

    private static async Task<EntryDto> UpdateAsync(TestGroup g, Guid id, EntryRequest req)
    {
        var res = await g.Client().PutAsJsonAsync($"/api/entries/{id}", req);
        Assert.True(res.IsSuccessStatusCode, await res.Content.ReadAsStringAsync());
        return (await res.Content.ReadFromJsonAsync<EntryDto>())!;
    }

    private static async Task<List<MemberDto>> MembersAsync(TestGroup g) =>
        (await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!;

    private static async Task<MemberDto> UpdateMemberAsync(TestGroup g, Guid id, UpdateMemberRequest req)
    {
        var res = await g.Client().PutAsJsonAsync($"/api/members/{id}", req);
        Assert.True(res.IsSuccessStatusCode, await res.Content.ReadAsStringAsync());
        return (await res.Content.ReadFromJsonAsync<MemberDto>())!;
    }

    // --- Movimenti ------------------------------------------------------------------------------

    [Fact]
    public async Task Reverting_creation_deletes_the_entry_and_is_recorded_as_a_new_event()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var entry = await g.AddEntryAsync(Requests.Expense(a.Id, 1000, a.Id, b.Id));
        var created = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Created);

        var result = await RevertOkAsync(g.Client(b.Id), created.Id);
        Assert.False(result.DryRun);
        Assert.Equal(1, result.EntriesDeleted);
        Assert.Equal(0, result.EntriesRestored);
        Assert.Empty(result.Skipped);

        var after = await GetEntryAsync(g, entry.Id);
        Assert.NotNull(after.DeletedAt);
        Assert.Equal(2, after.Version);
        Assert.All((await g.BalancesAsync()).Balances, x => Assert.Equal(0, x.BalanceCents));

        // Lo storico cresce: l'evento annullato resta, e ce n'è uno nuovo che lo indica.
        var reverted = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Reverted);
        Assert.Equal(created.Id, reverted.RevertsEventId);
        Assert.Equal([reverted.Id], result.EventIds);
        Assert.Equal("Bruno", reverted.Actor);
        Assert.Equal(entry.Id.ToString(), reverted.EntityId);
        Assert.Equal(JsonValueKind.Null, reverted.Before!.Value.GetProperty("deletedAt").ValueKind);
        Assert.NotEqual(JsonValueKind.Null, reverted.After!.Value.GetProperty("deletedAt").ValueKind);
        Assert.Contains(await EventsAsync(g), e => e.Id == created.Id);

        // Già eliminato: non c'è nulla da annullare.
        await AssertConflictAsync(await RevertAsync(g.Client(), created.Id), "Non c'è nulla da annullare");

        // Annullare l'annullamento lo fa tornare.
        var again = await RevertOkAsync(g.Client(), reverted.Id);
        Assert.Equal(1, again.EntriesRestored);
        Assert.Null((await GetEntryAsync(g, entry.Id)).DeletedAt);
    }

    [Fact]
    public async Task Reverting_an_update_goes_back_to_before_that_change_even_with_later_changes()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var c = await g.AddMemberAsync("Carla");
        var entry = await g.AddEntryAsync(Requests.Exact(EntryType.Expense, a.Id, 1000, (a.Id, 700), (b.Id, 300)) with { Category = "Cibo" });

        // Due modifiche: la prima cambia tutto, la seconda ancora.
        await UpdateAsync(g, entry.Id, new EntryRequest(new DateOnly(2026, 11, 2), EntryType.Income, "Seconda versione", b.Id, 900,
            SplitMode.Equal, [new ShareInput(b.Id), new ShareInput(c.Id)]));
        var firstUpdate = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Updated);
        await UpdateAsync(g, entry.Id, Requests.Expense(c.Id, 50, c.Id) with { Description = "Terza versione" });

        var result = await RevertOkAsync(g.Client(), firstUpdate.Id);
        Assert.Equal(1, result.EntriesRestored);
        var back = await GetEntryAsync(g, entry.Id);
        Assert.Equal(4, back.Version);
        Assert.Equal(entry.Date, back.Date);
        Assert.Equal(EntryType.Expense, back.Type);
        Assert.Equal("Movimento di prova", back.Description);
        Assert.Equal("Cibo", back.Category);
        Assert.Equal(a.Id, back.PaidById);
        Assert.Equal("Anna", back.PaidByName);
        Assert.Equal(1000, back.TotalCents);
        Assert.Equal([(a.Id, 700L), (b.Id, 300L)], back.Shares.Select(s => (s.MemberId, s.AmountCents)).OrderByDescending(s => s.Item2));
        var balances = (await g.BalancesAsync()).Balances.ToDictionary(x => x.MemberName, x => x.BalanceCents);
        Assert.Equal(300, balances["Anna"]);
        Assert.Equal(-300, balances["Bruno"]);
        Assert.Equal(0, balances["Carla"]);

        var reverted = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Reverted);
        Assert.Equal(firstUpdate.Id, reverted.RevertsEventId);
        Assert.Equal("Terza versione", reverted.Before!.Value.GetProperty("description").GetString());
        Assert.Equal("Movimento di prova", reverted.After!.Value.GetProperty("description").GetString());
        Assert.Equal(4, reverted.After!.Value.GetProperty("version").GetInt32());

        // È già così: annullare di nuovo la stessa modifica non fa nulla.
        await AssertConflictAsync(await RevertAsync(g.Client(), firstUpdate.Id), "è già com'era prima");

        // Anche un evento "reverted" si annulla: si torna alla terza versione.
        await RevertOkAsync(g.Client(), reverted.Id);
        var third = await GetEntryAsync(g, entry.Id);
        Assert.Equal("Terza versione", third.Description);
        Assert.Equal(50, third.TotalCents);
        Assert.Equal(5, third.Version);
        Assert.Equal(c.Id, Assert.Single(third.Shares).MemberId);

        // Tutto nello storico del movimento, in ordine.
        var history = (await g.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{entry.Id}/history"))!;
        Assert.Equal(
            [AuditAction.Created, AuditAction.Updated, AuditAction.Updated, AuditAction.Reverted, AuditAction.Reverted],
            history.Select(e => e.Action));
    }

    [Fact]
    public async Task Reverting_restores_foreign_currency_fields_and_original_share_amounts()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var entry = await g.AddEntryAsync(Requests.Exact(EntryType.Expense, a.Id, 5000, (a.Id, 2001), (b.Id, 2999))
            with { OriginalCurrency = "USD", ExchangeRate = 0.9234m });
        Assert.Equal("USD", entry.OriginalCurrency);

        // La modifica lo riporta nella valuta del gruppo.
        await UpdateAsync(g, entry.Id, Requests.Expense(a.Id, 1234, a.Id, b.Id));
        var update = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Updated);
        await RevertOkAsync(g.Client(), update.Id);

        var back = await GetEntryAsync(g, entry.Id);
        Assert.Equal("USD", back.OriginalCurrency);
        Assert.Equal(5000, back.OriginalTotalCents);
        Assert.Equal(0.9234m, back.ExchangeRate);
        Assert.Equal(entry.TotalCents, back.TotalCents);
        Assert.Equal(
            entry.Shares.Select(s => (s.MemberId, s.AmountCents, s.OriginalAmountCents)).Order(),
            back.Shares.Select(s => (s.MemberId, s.AmountCents, s.OriginalAmountCents)).Order());
        Assert.Equal(back.TotalCents, back.Shares.Sum(s => s.AmountCents));
        Assert.Equal(3, back.Version);
    }

    [Fact]
    public async Task Reverting_delete_restores_and_reverting_restore_deletes()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var entry = await g.AddEntryAsync(Requests.Expense(a.Id, 500, a.Id));
        (await g.Client().DeleteAsync($"/api/entries/{entry.Id}")).EnsureSuccessStatusCode();
        var deleted = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Deleted);

        // deleted → ripristino.
        var r1 = await RevertOkAsync(g.Client(), deleted.Id);
        Assert.Equal(1, r1.EntriesRestored);
        Assert.Null((await GetEntryAsync(g, entry.Id)).DeletedAt);
        await AssertConflictAsync(await RevertAsync(g.Client(), deleted.Id), "Non c'è nulla da annullare");

        // restored → eliminazione logica.
        (await g.Client().DeleteAsync($"/api/entries/{entry.Id}")).EnsureSuccessStatusCode();
        (await g.Client().PostAsync($"/api/entries/{entry.Id}/restore", null)).EnsureSuccessStatusCode();
        var restored = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Restored);
        var r2 = await RevertOkAsync(g.Client(), restored.Id);
        Assert.Equal(1, r2.EntriesDeleted);
        var after = await GetEntryAsync(g, entry.Id);
        Assert.NotNull(after.DeletedAt);
        Assert.Equal(6, after.Version); // creato, eliminato, annullato, eliminato, ripristinato, annullato
    }

    [Fact]
    public async Task Snapshot_with_members_that_no_longer_exist_is_refused_until_the_member_is_back()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var c = await g.AddMemberAsync("Carla");
        c = (await MembersAsync(g)).Single(m => m.Id == c.Id); // com'è salvato (la data ha la precisione del database)
        var entry = await g.AddEntryAsync(Requests.Expense(a.Id, 1000, a.Id, c.Id));
        await UpdateAsync(g, entry.Id, Requests.Expense(a.Id, 1000, a.Id));
        var update = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Updated);
        (await g.Client().DeleteAsync($"/api/members/{c.Id}")).EnsureSuccessStatusCode();

        var refused = await RevertAsync(g.Client(), update.Id);
        await AssertConflictAsync(refused, "«Carla» non fa più parte del gruppo");
        Assert.Equal(2, (await GetEntryAsync(g, entry.Id)).Version);

        // Membro eliminato → ricreato con lo stesso id (e la stessa data di creazione).
        var memberDeleted = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Deleted);
        var result = await RevertOkAsync(g.Client(), memberDeleted.Id);
        Assert.Equal(1, result.MembersRestored);
        var carla = Assert.Single(await MembersAsync(g), m => m.Name == "Carla");
        Assert.Equal(c.Id, carla.Id);
        Assert.Equal(c.CreatedAt, carla.CreatedAt);
        await AssertConflictAsync(await RevertAsync(g.Client(), memberDeleted.Id), "Non c'è nulla da annullare");

        await RevertOkAsync(g.Client(), update.Id);
        Assert.Equal(2, (await GetEntryAsync(g, entry.Id)).Shares.Count);
    }

    // --- Membri ---------------------------------------------------------------------------------

    [Fact]
    public async Task Member_rename_and_archive_can_be_reverted_unless_the_name_is_taken()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        await UpdateMemberAsync(g, a.Id, new UpdateMemberRequest(Name: "Annalisa"));
        var rename = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Updated);
        await UpdateMemberAsync(g, a.Id, new UpdateMemberRequest(IsArchived: true));
        var archive = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Updated);

        // Archiviazione annullata: il nome (cambiato prima) resta.
        var r1 = await RevertOkAsync(g.Client(), archive.Id);
        Assert.Equal(1, r1.MembersRestored);
        var m = Assert.Single(await MembersAsync(g));
        Assert.False(m.IsArchived);
        Assert.Equal("Annalisa", m.Name);
        await AssertConflictAsync(await RevertAsync(g.Client(), archive.Id), "Non c'è nulla da annullare");

        // Il vecchio nome ora è di un altro: 409, nulla cambia.
        var other = await g.AddMemberAsync("Anna");
        await AssertConflictAsync(await RevertAsync(g.Client(), rename.Id), "Esiste già un membro che si chiama \"Anna\"");
        Assert.Contains(await MembersAsync(g), x => x.Id == a.Id && x.Name == "Annalisa");

        (await g.Client().DeleteAsync($"/api/members/{other.Id}")).EnsureSuccessStatusCode();
        await RevertOkAsync(g.Client(), rename.Id);
        Assert.Equal("Anna", Assert.Single(await MembersAsync(g)).Name);
        var reverted = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Reverted);
        Assert.Equal(rename.Id, reverted.RevertsEventId);
        Assert.Equal("Annalisa", reverted.Before!.Value.GetProperty("name").GetString());
        Assert.Equal("Anna", reverted.After!.Value.GetProperty("name").GetString());
    }

    [Fact]
    public async Task Member_creation_is_reverted_only_without_entries()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var createdA = (await EventsAsync(g)).Single(e => e.EntityType == AuditEntityType.Member && e.EntityId == a.Id.ToString());
        var createdB = (await EventsAsync(g)).Single(e => e.EntityType == AuditEntityType.Member && e.EntityId == b.Id.ToString());
        var entry = await g.AddEntryAsync(Requests.Expense(a.Id, 100, a.Id));

        // Con movimenti (anche eliminati) non si elimina.
        await AssertConflictAsync(await RevertAsync(g.Client(), createdA.Id), "Il membro ha dei movimenti");
        (await g.Client().DeleteAsync($"/api/entries/{entry.Id}")).EnsureSuccessStatusCode();
        await AssertConflictAsync(await RevertAsync(g.Client(), createdA.Id), "Il membro ha dei movimenti");

        var result = await RevertOkAsync(g.Client(), createdB.Id);
        Assert.Equal(1, result.MembersDeleted);
        Assert.Equal("Anna", Assert.Single(await MembersAsync(g)).Name);
        var reverted = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Reverted);
        Assert.Equal(createdB.Id, reverted.RevertsEventId);
        Assert.Null(reverted.After);
        await AssertConflictAsync(await RevertAsync(g.Client(), createdB.Id), "Non c'è nulla da annullare");

        // Annullare l'annullamento lo ricrea con lo stesso id.
        await RevertOkAsync(g.Client(), reverted.Id);
        Assert.Contains(await MembersAsync(g), m => m.Id == b.Id && m.Name == "Bruno");
    }

    [Fact]
    public async Task Protected_names_follow_the_same_rules_as_member_changes_and_admin_is_exempt()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        await UpdateMemberAsync(g, a.Id, new UpdateMemberRequest(Name: "Annalisa"));
        var rename = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Updated);

        // Anna protegge il nome dal suo dispositivo.
        var key = Secrets.GenerateToken();
        var register = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{a.Id}/keys") { Content = JsonContent.Create(new { }) };
        register.Headers.Add(PandaCountHeaders.NewMemberKey, key);
        Assert.Equal(HttpStatusCode.Created, (await g.Client(a.Id).SendAsync(register)).StatusCode);

        // Chi non ha la chiave non può annullare la rinomina (né da anonimo, né dichiarandosi un altro).
        foreach (var client in new[] { g.Client(), g.Client(b.Id) })
        {
            var res = await RevertAsync(client, rename.Id);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
            Assert.Equal(ProblemCodes.MemberProtected, (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
        }
        Assert.Contains(await MembersAsync(g), m => m.Name == "Annalisa");

        // Con la chiave sì, e l'evento è verificato.
        var owner = g.Client(a.Id);
        owner.DefaultRequestHeaders.Add(PandaCountHeaders.MemberKey, key);
        await RevertOkAsync(owner, rename.Id);
        var reverted = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Reverted);
        Assert.True(reverted.ActorVerified);
        Assert.Contains(await MembersAsync(g), m => m.Id == a.Id && m.Name == "Anna");

        // L'amministrazione non ha il vincolo: annulla l'annullamento senza chiavi.
        var adminRes = await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/audit/{reverted.Id}/revert", null);
        Assert.Equal(HttpStatusCode.OK, adminRes.StatusCode);
        Assert.Contains(await MembersAsync(g), m => m.Id == a.Id && m.Name == "Annalisa");
        var byAdmin = await LastEventAsync(g, AuditEntityType.Member, AuditAction.Reverted);
        Assert.Equal(RequestActor.Admin, byAdmin.Actor);
        Assert.Equal(reverted.Id, byAdmin.RevertsEventId);
    }

    // --- Import ---------------------------------------------------------------------------------

    private const string ImportJson = """
        [
          { "date": "2026-12-01", "type": "expense", "description": "Cena", "paid_by": "Anna", "total": 30.00, "shares": { "Anna": 15.00, "Bruno": 15.00 } },
          { "date": "2026-12-02", "type": "expense", "description": "Taxi", "paid_by": "Carla", "total": 20.00, "shares": { "Carla": 10.00, "Anna": 10.00 } },
          { "date": "2026-12-03", "type": "expense", "description": "Museo", "paid_by": "Dario", "total": 12.00, "shares": { "Dario": 12.00 } }
        ]
        """;

    private static async Task<AuditEventDto> ImportAsync(TestGroup g)
    {
        var res = await g.Client().PostAsync("/api/import/tricount", Json(ImportJson));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        return await LastEventAsync(g, AuditEntityType.Import, AuditAction.Imported);
    }

    [Fact]
    public async Task Import_writes_one_batch_id_and_reverting_it_removes_untouched_entries_and_its_members()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna"); // esisteva già: non è dell'import
        var manual = await g.AddEntryAsync(Requests.Expense(anna.Id, 700, anna.Id));
        var import = await ImportAsync(g);

        // Tutti gli eventi dell'import (3 membri, 3 movimenti, riepilogo) hanno lo stesso batchId; gli altri nessuno.
        Assert.NotNull(import.BatchId);
        var all = await EventsAsync(g);
        var batch = all.Where(e => e.BatchId == import.BatchId).ToList();
        Assert.Equal(7, batch.Count);
        Assert.Equal(3, batch.Count(e => e.EntityType == AuditEntityType.Member && e.Action == AuditAction.Created));
        Assert.Equal(3, batch.Count(e => e.EntityType == AuditEntityType.Entry && e.Action == AuditAction.Imported));
        Assert.All(all.Where(e => e.BatchId != import.BatchId), e => Assert.Null(e.BatchId));

        // «Museo» viene modificato dopo l'import (e Dario non compare più da nessuna parte).
        var entries = (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items;
        var museo = entries.Single(e => e.Description == "Museo");
        await UpdateAsync(g, museo.Id, Requests.Expense(anna.Id, 1200, anna.Id) with { Description = "Museo" });

        var result = await RevertOkAsync(g.Client(anna.Id), import.Id);
        Assert.Equal(2, result.EntriesDeleted);
        Assert.Equal(1, result.MembersDeleted);  // Dario: nessun movimento lo cita più
        Assert.Equal(2, result.MembersArchived); // Bruno e Carla: citati dai movimenti eliminati (ripristinabili)
        var skipped = Assert.Single(result.Skipped);
        Assert.Equal(AuditEntityType.Entry, skipped.EntityType);
        Assert.Equal(museo.Id.ToString(), skipped.EntityId);
        Assert.Equal("Museo", skipped.Label);
        Assert.Contains("Modificato dopo l'import", skipped.Reason);

        var left = (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items;
        Assert.Equal([manual.Id, museo.Id], left.Select(e => e.Id).Order());
        var members = await MembersAsync(g);
        Assert.Equal(["Anna", "Bruno", "Carla"], members.Select(m => m.Name));
        Assert.False(members.Single(m => m.Name == "Anna").IsArchived);
        Assert.True(members.Single(m => m.Name == "Bruno").IsArchived);
        Assert.True(members.Single(m => m.Name == "Carla").IsArchived);
        Assert.Equal(0, (await g.BalancesAsync()).Balances.Sum(b => b.BalanceCents));

        // Eventi dell'annullamento: uno per elemento più il riepilogo, con un batchId tutto loro.
        var after = await EventsAsync(g);
        var summary = after.Single(e => e.EntityType == AuditEntityType.Import && e.Action == AuditAction.Reverted);
        Assert.Equal(import.Id, summary.RevertsEventId);
        Assert.Equal(import.EntityId, summary.EntityId);
        Assert.NotNull(summary.BatchId);
        Assert.NotEqual(import.BatchId, summary.BatchId);
        Assert.Equal(2, summary.After!.Value.GetProperty("entriesDeleted").GetInt32());
        Assert.Equal(1, summary.After!.Value.GetProperty("entriesSkipped").GetInt32());
        var revertBatch = after.Where(e => e.BatchId == summary.BatchId).ToList();
        Assert.Equal(6, revertBatch.Count);
        Assert.All(revertBatch, e => Assert.Equal(AuditAction.Reverted, e.Action));
        Assert.All(revertBatch, e => Assert.Equal("Anna", e.Actor));
        Assert.All(revertBatch.Where(e => e.EntityType != AuditEntityType.Import),
            e => Assert.Contains(batch, original => original.Id == e.RevertsEventId && original.EntityId == e.EntityId));
        Assert.Equal(result.EventIds.Order(), revertBatch.Select(e => e.Id).Order());

        // La seconda volta non c'è più nulla da annullare; il riepilogo dell'annullamento non è annullabile.
        await AssertConflictAsync(await RevertAsync(g.Client(), import.Id), "Non c'è nulla da annullare");
        await AssertConflictAsync(await RevertAsync(g.Client(), summary.Id), "non è annullabile");

        // I singoli movimenti si possono far tornare uno per uno.
        var cena = revertBatch.First(e => e.EntityType == AuditEntityType.Entry);
        await RevertOkAsync(g.Client(), cena.Id);
        Assert.Equal(3, (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
    }

    [Fact]
    public async Task Import_revert_skips_protected_members_and_old_imports_without_batch_are_refused()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var import = await ImportAsync(g);
        var bruno = (await MembersAsync(g)).Single(m => m.Name == "Bruno");
        var key = Secrets.GenerateToken();
        var register = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{bruno.Id}/keys") { Content = JsonContent.Create(new { }) };
        register.Headers.Add(PandaCountHeaders.NewMemberKey, key);
        Assert.Equal(HttpStatusCode.Created, (await g.Client(bruno.Id).SendAsync(register)).StatusCode);

        var result = await RevertOkAsync(g.Client(), import.Id);
        Assert.Equal(3, result.EntriesDeleted);
        Assert.Equal(3, result.MembersArchived); // Anna, Carla, Dario
        var skipped = Assert.Single(result.Skipped);
        Assert.Equal(AuditEntityType.Member, skipped.EntityType);
        Assert.Equal("Bruno", skipped.Label);
        Assert.Contains("protetto", skipped.Reason);
        Assert.False((await MembersAsync(g)).Single(m => m.Name == "Bruno").IsArchived);

        // Un import di prima (riepilogo senza batch_id) non è annullabile.
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var insert = new NpgsqlCommand("""
            INSERT INTO audit_events (group_id, created_at, actor, actor_verified, action, entity_type, entity_id, after)
            VALUES (@g, now(), 'anonimo', false, 'imported', 'import', @e, '{"source":"tricount","imported":3}'::jsonb)
            RETURNING id
            """, conn);
        insert.Parameters.AddWithValue("g", g.Id);
        insert.Parameters.AddWithValue("e", Guid.NewGuid().ToString());
        var oldId = (long)(await insert.ExecuteScalarAsync())!;
        var count = (await EventsAsync(g)).Count;
        var res = await RevertAsync(g.Client(), oldId);
        await AssertConflictAsync(res, "non è annullabile");
        Assert.Equal(count, (await EventsAsync(g)).Count);
    }

    // --- Non annullabili, gruppo archiviato, isolamento -----------------------------------------

    [Fact]
    public async Task Group_link_and_key_events_are_not_revertable_with_the_group_token()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Casa");
        var a = await g.AddMemberAsync("Anna");
        (await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Name: "Casa nuova"))).EnsureSuccessStatusCode();
        var register = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{a.Id}/keys") { Content = JsonContent.Create(new { }) };
        register.Headers.Add(PandaCountHeaders.NewMemberKey, Secrets.GenerateToken());
        Assert.Equal(HttpStatusCode.Created, (await g.Client(a.Id).SendAsync(register)).StatusCode);
        (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{a.Id}/keys")).EnsureSuccessStatusCode();
        var rotated = await (await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null)).Content.ReadFromJsonAsync<GroupLinkDto>();
        g = g with { Token = rotated!.AccessToken };

        var events = await EventsAsync(g);
        var notRevertable = events.Where(e =>
            e.EntityType == AuditEntityType.Group
            || e.Action is AuditAction.MemberKeyAdded or AuditAction.MemberKeysReset or AuditAction.TokenRotated).ToList();
        Assert.Equal(5, notRevertable.Count); // gruppo creato, rinominato, chiave aggiunta, chiavi azzerate, link rigenerato
        foreach (var e in notRevertable)
            await AssertConflictAsync(await RevertAsync(g.Client(), e.Id), "non è annullabile");
        Assert.Equal(events.Count, (await EventsAsync(g)).Count);

        // Anche per l'amministrazione creazione del gruppo, link e chiavi non si annullano.
        foreach (var e in notRevertable.Where(e => !(e.EntityType == AuditEntityType.Group && e.Action == AuditAction.Updated)))
            await AssertConflictAsync(
                await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/audit/{e.Id}/revert", null), "non è annullabile");

        Assert.Equal(HttpStatusCode.NotFound, (await RevertAsync(g.Client(), 9_999_999)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await RevertAsync(app.Anonymous(), events[0].Id)).StatusCode);
    }

    [Fact]
    public async Task Archived_group_is_read_only_for_the_group_token_but_admin_can_revert_even_the_archiving()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Casa");
        var a = await g.AddMemberAsync("Anna");
        var entry = await g.AddEntryAsync(Requests.Expense(a.Id, 100, a.Id));
        var created = await LastEventAsync(g, AuditEntityType.Entry, AuditAction.Created);
        var admin = app.Admin();
        (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Name: "Casa al mare"))).EnsureSuccessStatusCode();
        var renamed = await LastEventAsync(g, AuditEntityType.Group, AuditAction.Updated);
        (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(IsArchived: true))).EnsureSuccessStatusCode();
        var archived = await LastEventAsync(g, AuditEntityType.Group, AuditAction.Updated);

        // Token del gruppo: sola lettura, come le altre scritture.
        await AssertConflictAsync(await RevertAsync(g.Client(), created.Id), "archiviato");
        Assert.Null((await GetEntryAsync(g, entry.Id)).DeletedAt);

        // L'amministrazione annulla anche in un gruppo archiviato.
        var res = await admin.PostAsync($"/api/admin/groups/{g.Id}/audit/{created.Id}/revert", null);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.NotNull((await GetEntryAsync(g, entry.Id)).DeletedAt);

        // Archiviazione annullata: il gruppo torna scrivibile, il nome (cambiato prima) resta.
        var unarchive = await (await admin.PostAsync($"/api/admin/groups/{g.Id}/audit/{archived.Id}/revert", null))
            .Content.ReadFromJsonAsync<RevertResultDto>();
        Assert.True(unarchive!.GroupRestored);
        var group = Assert.Single((await admin.GetFromJsonAsync<List<AdminGroupDto>>("/api/admin/groups"))!);
        Assert.False(group.IsArchived);
        Assert.Equal("Casa al mare", group.Name);
        await g.AddMemberAsync("Bruno");
        await AssertConflictAsync(
            await admin.PostAsync($"/api/admin/groups/{g.Id}/audit/{archived.Id}/revert", null), "Non c'è nulla da annullare");

        // Rinomina annullata.
        (await admin.PostAsync($"/api/admin/groups/{g.Id}/audit/{renamed.Id}/revert", null)).EnsureSuccessStatusCode();
        Assert.Equal("Casa", Assert.Single((await admin.GetFromJsonAsync<List<AdminGroupDto>>("/api/admin/groups"))!).Name);
        var reverted = await LastEventAsync(g, AuditEntityType.Group, AuditAction.Reverted);
        Assert.Equal(renamed.Id, reverted.RevertsEventId);
        Assert.Equal(RequestActor.Admin, reverted.Actor);
        Assert.Equal("Casa al mare", reverted.Before!.Value.GetProperty("name").GetString());
        Assert.Equal("Casa", reverted.After!.Value.GetProperty("name").GetString());
    }

    [Fact]
    public async Task Events_of_another_group_cannot_be_reverted_or_listed()
    {
        await using var app = new TestApp();
        var g1 = await app.CreateGroupAsync("Uno");
        var g2 = await app.CreateGroupAsync("Due");
        var a = await g1.AddMemberAsync("Anna");
        var entry = await g1.AddEntryAsync(Requests.Expense(a.Id, 100, a.Id));
        await g2.AddMemberAsync("Zoe");
        var created = await LastEventAsync(g1, AuditEntityType.Entry, AuditAction.Created);
        var admin = app.Admin();

        // Con il token (o l'id) di un altro gruppo l'evento non esiste.
        Assert.Equal(HttpStatusCode.NotFound, (await RevertAsync(g2.Client(), created.Id)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await admin.PostAsync($"/api/admin/groups/{g2.Id}/audit/{created.Id}/revert", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await admin.PostAsync($"/api/admin/groups/{Guid.NewGuid()}/audit/{created.Id}/revert", null)).StatusCode);
        Assert.Null((await GetEntryAsync(g1, entry.Id)).DeletedAt);
        Assert.DoesNotContain(await EventsAsync(g1), e => e.Action == AuditAction.Reverted);
        Assert.DoesNotContain(await EventsAsync(g2), e => e.Action == AuditAction.Reverted);

        // Storico dall'amministrazione: solo quel gruppo, stessi filtri e paginazione dello storico.
        var list1 = (await admin.GetFromJsonAsync<PagedResult<AuditEventDto>>($"/api/admin/groups/{g1.Id}/audit"))!;
        Assert.Equal((await EventsAsync(g1)).Select(e => e.Id), list1.Items.Select(e => e.Id));
        var list2 = (await admin.GetFromJsonAsync<PagedResult<AuditEventDto>>($"/api/admin/groups/{g2.Id}/audit"))!;
        Assert.Equal(2, list2.TotalCount); // gruppo creato, Zoe
        Assert.DoesNotContain(list2.Items, e => list1.Items.Any(o => o.Id == e.Id));
        var filtered = (await admin.GetFromJsonAsync<PagedResult<AuditEventDto>>(
            $"/api/admin/groups/{g1.Id}/audit?entityType=entry&action=created&actor=anonimo&pageSize=1"))!;
        Assert.Equal(created.Id, Assert.Single(filtered.Items).Id);
        Assert.Equal(1, filtered.PageSize);
        var none = (await admin.GetFromJsonAsync<PagedResult<AuditEventDto>>(
            $"/api/admin/groups/{g1.Id}/audit?to={Uri.EscapeDataString(created.CreatedAt.AddDays(-1).ToString("o"))}"))!;
        Assert.Empty(none.Items);
        Assert.Equal(HttpStatusCode.BadRequest, (await admin.GetAsync($"/api/admin/groups/{g1.Id}/audit?action=boh")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await admin.GetAsync($"/api/admin/groups/{Guid.NewGuid()}/audit")).StatusCode);

        // Servono il token admin: quello del gruppo non basta.
        Assert.Equal(HttpStatusCode.Unauthorized, (await g1.Client().GetAsync($"/api/admin/groups/{g1.Id}/audit")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await g1.Client().PostAsync($"/api/admin/groups/{g1.Id}/audit/{created.Id}/revert", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await g1.Client().PostAsJsonAsync($"/api/admin/groups/{g1.Id}/revert-to", new RevertToRequest(created.CreatedAt))).StatusCode);
    }

    // --- Riporta il gruppo a una data -----------------------------------------------------------

    private static Task<HttpResponseMessage> RevertToAsync(TestApp app, Guid groupId, DateTimeOffset at, bool dryRun = false) =>
        app.Admin().PostAsJsonAsync($"/api/admin/groups/{groupId}/revert-to", new RevertToRequest(at, dryRun));

    private static async Task<RevertResultDto> RevertToOkAsync(TestApp app, Guid groupId, DateTimeOffset at, bool dryRun = false)
    {
        var res = await RevertToAsync(app, groupId, at, dryRun);
        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}: {await res.Content.ReadAsStringAsync()}");
        return (await res.Content.ReadFromJsonAsync<RevertResultDto>())!;
    }

    /// <summary>Istante dell'ultimo evento: tutto quello che viene dopo è "successivo".</summary>
    private static async Task<DateTimeOffset> NowMarkAsync(TestGroup g) => (await EventsAsync(g))[0].CreatedAt;

    [Fact]
    public async Task Revert_to_previews_with_dry_run_then_brings_entries_and_members_back()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var zoe = await g.AddMemberAsync("Zoe");
        var e1 = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        var e0 = await g.AddEntryAsync(Requests.Expense(bruno.Id, 400, anna.Id, bruno.Id) with { Description = "Poi eliminata" });
        var untouched = await g.AddEntryAsync(Requests.Expense(anna.Id, 60, anna.Id, bruno.Id) with { Description = "Mai toccata" });
        var balancesThen = (await g.BalancesAsync()).Balances.ToDictionary(b => b.MemberId, b => b.BalanceCents);
        var at = await NowMarkAsync(g);

        // Dopo: una modifica (due volte), un'eliminazione, movimenti e membri nuovi, una rinomina, un membro eliminato.
        await UpdateAsync(g, e1.Id, Requests.Expense(anna.Id, 2000, anna.Id));
        await UpdateAsync(g, e1.Id, Requests.Expense(bruno.Id, 3000, bruno.Id));
        (await g.Client().DeleteAsync($"/api/entries/{e0.Id}")).EnsureSuccessStatusCode();
        var e2 = await g.AddEntryAsync(Requests.Expense(bruno.Id, 500, anna.Id, bruno.Id));
        var carla = await g.AddMemberAsync("Carla");
        var e3 = await g.AddEntryAsync(Requests.Expense(carla.Id, 900, carla.Id, anna.Id));
        var dino = await g.AddMemberAsync("Dino");
        await UpdateMemberAsync(g, bruno.Id, new UpdateMemberRequest(Name: "Bruno Rossi", IsArchived: true));
        (await g.Client().DeleteAsync($"/api/members/{zoe.Id}")).EnsureSuccessStatusCode();
        var eventsBefore = (await EventsAsync(g)).Count;

        // Anteprima: stessi numeri, niente cambia e lo storico non cresce.
        var preview = await RevertToOkAsync(app, g.Id, at, dryRun: true);
        Assert.True(preview.DryRun);
        Assert.Empty(preview.EventIds);
        Assert.Equal(2, preview.EntriesRestored); // e1 com'era, e0 di nuovo attiva
        Assert.Equal(2, preview.EntriesDeleted);  // e2, e3
        Assert.Equal(2, preview.MembersRestored); // Bruno (nome e archiviazione), Zoe ricreata
        Assert.Equal(1, preview.MembersDeleted);  // Dino, mai usato
        Assert.Equal(1, preview.MembersArchived); // Carla: citata da e3 eliminata
        Assert.Empty(preview.Skipped);
        Assert.Equal(eventsBefore, (await EventsAsync(g)).Count);
        Assert.Equal(3000, (await GetEntryAsync(g, e1.Id)).TotalCents);
        Assert.Contains(await MembersAsync(g), m => m.Name == "Dino");
        Assert.DoesNotContain(await MembersAsync(g), m => m.Name == "Zoe");

        // Davvero.
        var result = await RevertToOkAsync(app, g.Id, at);
        Assert.False(result.DryRun);
        Assert.Equal(preview with { DryRun = false, EventIds = result.EventIds, Skipped = result.Skipped }, result);
        Assert.Empty(result.Skipped);

        var back = await GetEntryAsync(g, e1.Id);
        Assert.Equal(1000, back.TotalCents);
        Assert.Equal(anna.Id, back.PaidById);
        Assert.Equal(2, back.Shares.Count);
        Assert.Equal(4, back.Version);
        Assert.Null((await GetEntryAsync(g, e0.Id)).DeletedAt);
        Assert.NotNull((await GetEntryAsync(g, e2.Id)).DeletedAt);
        Assert.NotNull((await GetEntryAsync(g, e3.Id)).DeletedAt);
        Assert.Equal(1, (await GetEntryAsync(g, untouched.Id)).Version);

        var members = await MembersAsync(g);
        Assert.Equal(["Anna", "Bruno", "Carla", "Zoe"], members.Select(m => m.Name));
        Assert.Equal(bruno.Id, members.Single(m => m.Name == "Bruno").Id);
        Assert.False(members.Single(m => m.Name == "Bruno").IsArchived);
        Assert.True(members.Single(m => m.Name == "Carla").IsArchived);
        Assert.Equal(zoe.Id, members.Single(m => m.Name == "Zoe").Id);
        var balancesNow = (await g.BalancesAsync()).Balances.ToDictionary(b => b.MemberId, b => b.BalanceCents);
        foreach (var (id, cents) in balancesThen) Assert.Equal(cents, balancesNow[id]);
        Assert.Equal(0, balancesNow[carla.Id]);

        // Storico: un evento reverted per elemento più il riepilogo sul gruppo, tutti di "admin" e con lo stesso batchId;
        // ognuno indica il primo evento successivo all'istante.
        var events = await EventsAsync(g);
        var written = events.Where(e => result.EventIds.Contains(e.Id)).ToList();
        Assert.Equal(9, written.Count);
        Assert.Equal(eventsBefore + 9, events.Count);
        Assert.All(written, e => Assert.Equal(AuditAction.Reverted, e.Action));
        Assert.All(written, e => Assert.Equal(RequestActor.Admin, e.Actor));
        Assert.Single(written.Select(e => e.BatchId).Distinct());
        Assert.NotNull(written[0].BatchId);
        var summary = written.Single(e => e.EntityType == AuditEntityType.Group);
        Assert.Null(summary.RevertsEventId);
        Assert.Equal(at, summary.After!.Value.GetProperty("revertTo").GetDateTimeOffset());
        Assert.Equal(2, summary.After!.Value.GetProperty("entriesDeleted").GetInt32());
        var e1Reverted = written.Single(e => e.EntityId == e1.Id.ToString());
        var e1FirstUpdate = events.Last(e => e.EntityId == e1.Id.ToString() && e.Action == AuditAction.Updated);
        Assert.Equal(e1FirstUpdate.Id, e1Reverted.RevertsEventId);
        Assert.Equal(3000, e1Reverted.Before!.Value.GetProperty("totalCents").GetInt64());
        Assert.Equal(1000, e1Reverted.After!.Value.GetProperty("totalCents").GetInt64());

        // Rifarlo non cambia più nulla e non scrive eventi; il riepilogo non è annullabile.
        var again = await RevertToOkAsync(app, g.Id, at);
        Assert.Equal(new RevertResultDto(false, 0, 0, 0, 0, 0, false, [], []), again with { Skipped = [], EventIds = [] });
        Assert.Empty(again.EventIds);
        Assert.Equal(events.Count, (await EventsAsync(g)).Count);
        await AssertConflictAsync(
            await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/audit/{summary.Id}/revert", null), "non è annullabile");

        // «Riporta a prima dell'annullamento»: torna tutto com'era subito prima.
        var undo = await RevertToOkAsync(app, g.Id, events.First(e => !result.EventIds.Contains(e.Id)).CreatedAt);
        Assert.Equal(3000, (await GetEntryAsync(g, e1.Id)).TotalCents);
        Assert.NotNull((await GetEntryAsync(g, e0.Id)).DeletedAt);
        Assert.Null((await GetEntryAsync(g, e3.Id)).DeletedAt);
        Assert.Equal(["Anna", "Bruno Rossi", "Carla", "Dino"], (await MembersAsync(g)).Select(m => m.Name));
        Assert.Empty(undo.Skipped);
    }

    [Fact]
    public async Task Revert_to_handles_name_swaps_and_reports_what_it_skips()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("Bruno");
        var eva = await g.AddMemberAsync("Eva");
        var at = await NowMarkAsync(g);

        // Anna e Bruno si scambiano il nome.
        await UpdateMemberAsync(g, a.Id, new UpdateMemberRequest(Name: "X"));
        await UpdateMemberAsync(g, b.Id, new UpdateMemberRequest(Name: "Anna"));
        await UpdateMemberAsync(g, a.Id, new UpdateMemberRequest(Name: "Bruno"));
        // Eva viene eliminata e un'altra "Eva" prende il nome, con un movimento.
        (await g.Client().DeleteAsync($"/api/members/{eva.Id}")).EnsureSuccessStatusCode();
        var eva2 = await g.AddMemberAsync("Eva");
        var entry = await g.AddEntryAsync(Requests.Expense(eva2.Id, 300, eva2.Id));

        var result = await RevertToOkAsync(app, g.Id, at);
        Assert.Equal(2, result.MembersRestored);
        Assert.Equal(1, result.EntriesDeleted);
        Assert.Equal(1, result.MembersArchived);
        var skipped = Assert.Single(result.Skipped);
        Assert.Equal(AuditEntityType.Member, skipped.EntityType);
        Assert.Equal(eva.Id.ToString(), skipped.EntityId);
        Assert.Equal("Eva", skipped.Label);
        Assert.Contains("usato da un altro membro", skipped.Reason);

        var members = await MembersAsync(g);
        Assert.Equal("Anna", members.Single(m => m.Id == a.Id).Name);
        Assert.Equal("Bruno", members.Single(m => m.Id == b.Id).Name);
        Assert.True(members.Single(m => m.Id == eva2.Id).IsArchived);
        Assert.DoesNotContain(members, m => m.Id == eva.Id);
        Assert.NotNull((await GetEntryAsync(g, entry.Id)).DeletedAt);
        Assert.DoesNotContain(await MembersAsync(g), m => m.Name.StartsWith('~'));
    }

    [Fact]
    public async Task Revert_to_validates_the_timestamp_and_the_group()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var future = await RevertToAsync(app, g.Id, DateTimeOffset.UtcNow.AddHours(1));
        Assert.Equal(HttpStatusCode.BadRequest, future.StatusCode);
        Assert.Contains("futuro", await future.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.NotFound, (await RevertToAsync(app, Guid.NewGuid(), DateTimeOffset.UtcNow.AddHours(-1))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await app.Anonymous().PostAsJsonAsync($"/api/admin/groups/{g.Id}/revert-to", new RevertToRequest(DateTimeOffset.UtcNow))).StatusCode);

        // A prima di tutto: il gruppo resta, i membri (senza movimenti) spariscono. Il gruppo non si tocca.
        var result = await RevertToOkAsync(app, g.Id, DateTimeOffset.UtcNow.AddDays(-1));
        Assert.Equal(1, result.MembersDeleted);
        Assert.False(result.GroupRestored);
        Assert.Empty(await MembersAsync(g));
        Assert.DoesNotContain(await MembersAsync(g), m => m.Id == a.Id);
        Assert.Single((await app.Admin().GetFromJsonAsync<List<AdminGroupDto>>("/api/admin/groups"))!);
    }
}
