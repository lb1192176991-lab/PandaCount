using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;
using static PandaCount.Tests.Infrastructure.Http;

namespace PandaCount.Tests;

/// <summary>Backup completo di un gruppo e ripristino come gruppo nuovo (amministrazione).</summary>
public class BackupTests
{
    private const string RestoreUrl = "/api/admin/groups/restore";

    private static async Task<string> BackupTextAsync(TestApp app, Guid groupId)
    {
        var res = await app.Admin().GetAsync($"/api/admin/groups/{groupId}/backup");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        return await res.Content.ReadAsStringAsync();
    }

    private static async Task<JsonObject> BackupNodeAsync(TestApp app, Guid groupId) =>
        JsonNode.Parse(await BackupTextAsync(app, groupId))!.AsObject();

    private static Task<HttpResponseMessage> RestoreAsync(TestApp app, string backup, bool newIds = false) =>
        app.Admin().PostAsync(RestoreUrl + (newIds ? "?newIds=true" : ""), Json(backup));

    private static async Task<(RestoreGroupResultDto Result, TestGroup Group)> RestoredAsync(TestApp app, string backup, bool newIds = false)
    {
        var res = await RestoreAsync(app, backup, newIds);
        if (res.StatusCode != HttpStatusCode.Created)
            throw new Xunit.Sdk.XunitException($"Ripristino fallito: {(int)res.StatusCode} {await res.Content.ReadAsStringAsync()}");
        var result = (await res.Content.ReadFromJsonAsync<RestoreGroupResultDto>())!;
        return (result, new TestGroup(app, result.Group.Id, result.Link.AccessToken));
    }

    private static async Task<T> ScalarAsync<T>(TestApp app, string sql)
    {
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        return (T)(await cmd.ExecuteScalarAsync())!;
    }

    private static async Task<List<EntryDto>> EntriesAsync(TestGroup g) =>
        (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?pageSize=500&includeDeleted=true"))!.Items.ToList();

    /// <summary>Storico dal più vecchio, come testo confrontabile (senza l'id dell'evento, che al ripristino cambia).</summary>
    private static async Task<List<string>> AuditLinesAsync(TestGroup g)
    {
        var events = (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=500"))!.Items;
        return events.Reverse().Select(e => string.Join(" | ",
            e.CreatedAt.ToString("O"), e.Actor, e.ActorMemberId, e.ActorVerified, e.Action, e.EntityType, e.EntityId,
            e.Before?.GetRawText(), e.After?.GetRawText(), e.BatchId)).ToList();
    }

    /// <summary>IBAN di esempio (controllo modulo 97 corretto) dei dati di pagamento di Bruno.</summary>
    private const string BrunoIban = "GB82WEST12345698765432";

    private sealed record Sample(TestGroup Group, MemberDto Anna, MemberDto Bruno, MemberDto Carla, EntryDto Dinner, EntryDto Usd, EntryDto Deleted, string AnnaKey);

    /// <summary>
    /// Un gruppo con un po' di tutto: membro archiviato, membro eliminato (resta solo nello storico), movimento
    /// modificato, movimento in valuta estera, movimento eliminato, dati di pagamento, nome protetto e un link
    /// personale non usato.
    /// </summary>
    private static async Task<Sample> SampleAsync(TestApp app, string name = "Vacanze")
    {
        var g = await app.CreateGroupAsync(name);
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");
        var dario = await g.AddMemberAsync("Dario");
        (await g.Client().DeleteAsync($"/api/members/{dario.Id}")).EnsureSuccessStatusCode();

        var dinner = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id, carla.Id), anna.Id);
        var update = Requests.Expense(anna.Id, 1001, anna.Id, bruno.Id, carla.Id) with { Description = "Cena al porto", Category = "Cibo", ExpectedVersion = 1 };
        (await g.Client(bruno.Id).PutAsJsonAsync($"/api/entries/{dinner.Id}", update)).EnsureSuccessStatusCode();
        dinner = (await g.Client().GetFromJsonAsync<EntryDto>($"/api/entries/{dinner.Id}"))!;

        var usd = await g.AddEntryAsync(Requests.Exact(EntryType.Expense, bruno.Id, 5000, (anna.Id, 1999), (bruno.Id, 3001))
            with { OriginalCurrency = "USD", ExchangeRate = 0.9225m });
        var transfer = await g.AddEntryAsync(Requests.Exact(EntryType.Transfer, carla.Id, 250, (anna.Id, 250)));
        Assert.Equal(EntryType.Transfer, transfer.Type);
        var deleted = await g.AddEntryAsync(Requests.Expense(carla.Id, 777, carla.Id, anna.Id));
        (await g.Client(carla.Id).DeleteAsync($"/api/entries/{deleted.Id}")).EnsureSuccessStatusCode();

        (await g.Client().PutAsJsonAsync($"/api/members/{carla.Id}", new UpdateMemberRequest(IsArchived: true))).EnsureSuccessStatusCode();
        (await g.Client(bruno.Id).PutAsJsonAsync($"/api/members/{bruno.Id}",
            new UpdateMemberRequest(Payment: new MemberPaymentDto(BrunoIban, "bruno82", "Satispay: 333 1234567")))).EnsureSuccessStatusCode();

        // Anna protegge il nome e prepara un link personale (che nel backup non deve entrare).
        var annaKey = Secrets.GenerateToken();
        var register = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{anna.Id}/keys") { Content = JsonContent.Create(new { label = "Telefono" }) };
        register.Headers.Add(PandaCountHeaders.NewMemberKey, annaKey);
        Assert.Equal(HttpStatusCode.Created, (await g.Client(anna.Id).SendAsync(register)).StatusCode);
        var link = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{anna.Id}/keys") { Content = JsonContent.Create(new { kind = "link" }) };
        link.Headers.Add(PandaCountHeaders.NewMemberKey, Secrets.GenerateToken());
        link.Headers.Add(PandaCountHeaders.MemberKey, annaKey);
        Assert.Equal(HttpStatusCode.Created, (await g.Client(anna.Id).SendAsync(link)).StatusCode);

        // Un movimento fatto da Anna con la chiave: evento "verificato".
        var withKey = g.Client(anna.Id);
        withKey.DefaultRequestHeaders.Add(PandaCountHeaders.MemberKey, annaKey);
        (await withKey.PostAsJsonAsync("/api/entries", Requests.Expense(anna.Id, 300, anna.Id, bruno.Id))).EnsureSuccessStatusCode();

        return new Sample(g, anna, bruno, carla, dinner, usd, deleted, annaKey);
    }

    private static HttpClient WithKey(TestGroup g, Guid memberId, string key)
    {
        var c = g.Client(memberId);
        c.DefaultRequestHeaders.Add(PandaCountHeaders.MemberKey, key);
        return c;
    }

    // --- Backup ---------------------------------------------------------------------------------

    [Fact]
    public async Task Backup_and_restore_require_the_admin_token()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.Anonymous().GetAsync($"/api/admin/groups/{g.Id}/backup")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync($"/api/admin/groups/{g.Id}/backup")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().PostAsync(RestoreUrl, Json("{}"))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().GetAsync($"/api/admin/groups/{Guid.NewGuid()}/backup")).StatusCode);
    }

    [Fact]
    public async Task Backup_has_everything_but_no_token_and_no_link_keys()
    {
        await using var app = new TestApp();
        var s = await SampleAsync(app);
        var res = await app.Admin().GetAsync($"/api/admin/groups/{s.Group.Id}/backup");
        Assert.Equal("application/json", res.Content.Headers.ContentType?.MediaType);
        Assert.Matches(@"^pandacount-backup-[0-9a-f]{8}-\d{8}-\d{4}\.json$", res.Content.Headers.ContentDisposition?.FileNameStar ?? "");
        Assert.Equal("no-store", res.Headers.CacheControl?.ToString());
        var text = await res.Content.ReadAsStringAsync();
        var backup = JsonSerializer.Deserialize<GroupBackupDto>(text, AuditWriter.SnapshotJson)!;

        Assert.Equal(BackupFormat.Name, backup.Format);
        Assert.Equal(1, backup.FormatVersion);
        Assert.Equal(s.Group.Id, backup.Group.Id);
        Assert.Equal(new[] { "Anna", "Bruno", "Carla" }, backup.Members.Select(m => m.Name).Order().ToArray());
        Assert.NotNull(backup.Members.Single(m => m.Name == "Carla").ArchivedAt);
        Assert.Equal(new MemberPaymentDto(BrunoIban, "bruno82", "Satispay: 333 1234567"), backup.Members.Single(m => m.Name == "Bruno").Payment);
        Assert.Null(backup.Members.Single(m => m.Name == "Anna").Payment);
        Assert.Equal(5, backup.Entries.Count);
        Assert.NotNull(backup.Entries.Single(e => e.Id == s.Deleted.Id).DeletedAt);
        Assert.Equal(2, backup.Entries.Single(e => e.Id == s.Dinner.Id).Version);
        var usd = backup.Entries.Single(e => e.Id == s.Usd.Id);
        Assert.Equal(("USD", 5000L, 0.9225m, 4613L), (usd.OriginalCurrency, usd.OriginalTotalCents, usd.ExchangeRate, usd.TotalCents));
        Assert.Equal(5000, usd.Shares.Sum(x => x.OriginalAmountCents));
        Assert.Equal(await ScalarAsync<long>(app, "SELECT count(*) FROM audit_events"), backup.AuditEvents.Count);

        // Chiavi: solo quella del dispositivo, e solo come hash.
        var key = Assert.Single(backup.MemberKeys);
        Assert.Equal((s.Anna.Id, "Telefono"), (key.MemberId, key.Label));
        Assert.Equal(Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(s.AnnaKey))), key.KeyHash);
        Assert.DoesNotContain(s.AnnaKey, text);
        Assert.Equal(2L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));

        // Mai il token del gruppo, né il suo hash (in nessuna codifica ragionevole).
        var tokenHash = SHA256.HashData(Encoding.UTF8.GetBytes(s.Group.Token));
        Assert.DoesNotContain(s.Group.Token, text);
        Assert.DoesNotContain(Convert.ToBase64String(tokenHash), text);
        Assert.DoesNotContain(Convert.ToHexString(tokenHash), text, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("token", text.Replace("tokenRotated", ""), StringComparison.OrdinalIgnoreCase);
    }

    // --- Giro completo --------------------------------------------------------------------------

    [Fact]
    public async Task Round_trip_on_a_clean_instance_keeps_ids_balances_history_and_keys()
    {
        await using var source = new TestApp();
        var s = await SampleAsync(source);
        var backup = await BackupTextAsync(source, s.Group.Id);

        await using var target = new TestApp();
        var (result, restored) = await RestoredAsync(target, backup);

        Assert.False(result.NewIds);
        Assert.Equal(s.Group.Id, result.Group.Id);
        Assert.Equal("Vacanze", result.Group.Name);
        Assert.Equal((3, 5, 1), (result.Members, result.Entries, result.MemberKeys));
        Assert.Equal(4, result.Group.EntryCount); // quelli non eliminati
        Assert.Equal("/g#" + result.Link.AccessToken, result.Link.LinkPath);

        // Link nuovo: quello vecchio qui non vale.
        Assert.NotEqual(s.Group.Token, result.Link.AccessToken);
        Assert.Equal(HttpStatusCode.Unauthorized, (await target.ForToken(s.Group.Token).GetAsync("/api/me")).StatusCode);

        // Membri, movimenti (eliminati compresi) e saldi identici.
        var withKey = WithKey(restored, s.Anna.Id, s.AnnaKey);
        Assert.Equal(
            JsonSerializer.Serialize(await WithKey(s.Group, s.Anna.Id, s.AnnaKey).GetFromJsonAsync<List<MemberDto>>("/api/members")),
            JsonSerializer.Serialize(await withKey.GetFromJsonAsync<List<MemberDto>>("/api/members")));
        Assert.Equal(JsonSerializer.Serialize(await EntriesAsync(s.Group)), JsonSerializer.Serialize(await EntriesAsync(restored)));
        Assert.Equal(JsonSerializer.Serialize(await s.Group.BalancesAsync()), JsonSerializer.Serialize(await restored.BalancesAsync()));
        Assert.Equal(
            await s.Group.Client().GetStringAsync("/api/settlements"),
            await restored.Client().GetStringAsync("/api/settlements"));

        // Storico identico, nello stesso ordine e con le date originali; in più l'evento finale dell'amministrazione.
        var before = await AuditLinesAsync(s.Group);
        var after = await AuditLinesAsync(restored);
        Assert.Equal(before.Count + 1, after.Count);
        Assert.Equal(before, after.Take(before.Count));
        Assert.Equal(before.Count, result.AuditEvents);
        var last = (await restored.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=1"))!.Items.Single();
        Assert.Equal((AuditAction.Restored, AuditEntityType.Group, "admin", s.Group.Id.ToString()), (last.Action, last.EntityType, last.Actor, last.EntityId));
        Assert.Equal("backup", last.After!.Value.GetProperty("source").GetString());
        Assert.DoesNotContain(result.Link.AccessToken, last.After.Value.GetRawText());
        static async Task<List<string>> HistoryAsync(TestGroup g, Guid entryId) =>
            (await g.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{entryId}/history"))!
                .Select(e => $"{e.CreatedAt:O} {e.Actor} {e.Action} {e.Before?.GetRawText()} {e.After?.GetRawText()}").ToList();
        Assert.Equal(2, (await HistoryAsync(restored, s.Dinner.Id)).Count);
        Assert.Equal(await HistoryAsync(s.Group, s.Dinner.Id), await HistoryAsync(restored, s.Dinner.Id));

        // Il nome protetto resta protetto e la chiave del dispositivo continua a funzionare.
        Assert.Equal(HttpStatusCode.Forbidden, (await restored.Client(s.Anna.Id).GetAsync("/api/me")).StatusCode);
        var me = await withKey.GetFromJsonAsync<MeDto>("/api/me");
        Assert.Equal("Anna", me!.Member!.Name);
        Assert.True(me.Member.IsProtected);
        // Il link personale non usato non è stato ripristinato.
        Assert.Equal(1L, await ScalarAsync<long>(target, "SELECT count(*) FROM member_keys"));
        Assert.Equal(0L, await ScalarAsync<long>(target, "SELECT count(*) FROM member_keys WHERE kind <> 'device'"));

        // Il gruppo ripristinato è vivo: la versione dei movimenti continua da dov'era.
        var update = Requests.Expense(s.Anna.Id, 2000, s.Anna.Id, s.Bruno.Id) with { ExpectedVersion = 2 };
        var updated = await withKey.PutAsJsonAsync($"/api/entries/{s.Dinner.Id}", update);
        Assert.Equal(HttpStatusCode.OK, updated.StatusCode);
        Assert.Equal(3, (await updated.Content.ReadFromJsonAsync<EntryDto>())!.Version);
        // ...e lo storico resta append-only anche per le righe reinserite.
        await using var conn = new NpgsqlConnection(target.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand("UPDATE audit_events SET actor = 'x'", conn);
        await Assert.ThrowsAsync<PostgresException>(() => cmd.ExecuteNonQueryAsync());
    }

    [Fact]
    public async Task Restore_accepts_multipart_and_a_second_backup_is_identical_except_for_the_new_event()
    {
        await using var source = new TestApp();
        var s = await SampleAsync(source);
        var backup = await BackupTextAsync(source, s.Group.Id);

        await using var target = new TestApp();
        var form = new MultipartFormDataContent();
        var file = new ByteArrayContent(Encoding.UTF8.GetBytes(backup));
        file.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        form.Add(file, "file", "backup.json");
        var res = await target.Admin().PostAsync(RestoreUrl, form);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        Assert.Equal($"/api/admin/groups/{s.Group.Id}", res.Headers.Location?.ToString());

        // Il backup del gruppo ripristinato contiene gli stessi dati (lo storico ha id nuovi e un evento in più).
        var first = JsonNode.Parse(backup)!.AsObject();
        var second = await BackupNodeAsync(target, s.Group.Id);
        foreach (var part in new[] { "group", "members", "memberKeys", "entries" })
            Assert.Equal(first[part]!.ToJsonString(), second[part]!.ToJsonString());
        Assert.Equal(first["auditEvents"]!.AsArray().Count + 1, second["auditEvents"]!.AsArray().Count);

        // Senza file, con due file o con un tipo non previsto: niente ripristino.
        Assert.Equal(HttpStatusCode.BadRequest, (await target.Admin().PostAsync(RestoreUrl, new MultipartFormDataContent { { new StringContent("x"), "campo" } })).StatusCode);
        Assert.Equal(HttpStatusCode.UnsupportedMediaType, (await target.Admin().PostAsync(RestoreUrl, new StringContent(backup, Encoding.UTF8, "text/plain"))).StatusCode);
    }

    // --- Gruppo già presente e copia con id nuovi -----------------------------------------------

    [Fact]
    public async Task Restore_of_an_existing_group_is_409_unless_new_ids()
    {
        await using var app = new TestApp();
        var s = await SampleAsync(app);
        var backup = await BackupTextAsync(app, s.Group.Id);

        var conflict = await RestoreAsync(app, backup);
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        Assert.Equal(BackupProblemCodes.GroupExists, await ProblemCodeAsync(conflict));
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM groups"));

        var (result, copy) = await RestoredAsync(app, backup, newIds: true);
        Assert.True(result.NewIds);
        Assert.NotEqual(s.Group.Id, result.Group.Id);
        Assert.Equal("Vacanze (copia)", result.Group.Name);
        Assert.Equal(0, result.MemberKeys);

        // Nessun id in comune con l'originale: membri, movimenti e tutto quello che lo storico cita.
        var originalMembers = (await WithKey(s.Group, s.Anna.Id, s.AnnaKey).GetFromJsonAsync<List<MemberDto>>("/api/members"))!;
        var copyMembers = (await copy.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!;
        Assert.Equal(originalMembers.Select(m => (m.Name, m.IsArchived)), copyMembers.Select(m => (m.Name, m.IsArchived)));
        Assert.Empty(originalMembers.Select(m => m.Id).Intersect(copyMembers.Select(m => m.Id)));
        // Le chiavi si scartano: nella copia il nome non è protetto.
        Assert.All(copyMembers, m => Assert.False(m.IsProtected));

        var originalEntries = await EntriesAsync(s.Group);
        var copyEntries = await EntriesAsync(copy);
        Assert.Empty(originalEntries.Select(e => e.Id).Intersect(copyEntries.Select(e => e.Id)));
        static string Shape(EntryDto e) => JsonSerializer.Serialize(new
        {
            e.Date, e.Type, e.Description, e.Category, e.PaidByName, e.TotalCents, e.Version, e.OriginalCurrency, e.OriginalTotalCents, e.ExchangeRate,
            e.CreatedAt, e.UpdatedAt, e.DeletedAt,
            Shares = e.Shares.OrderBy(x => x.MemberName).Select(x => new { x.MemberName, x.AmountCents, x.OriginalAmountCents }),
        });
        Assert.Equal(originalEntries.Select(Shape).Order(), copyEntries.Select(Shape).Order());

        // Riferimenti rimappati: pagante e quote puntano ai membri della copia.
        var byName = copyMembers.ToDictionary(m => m.Name, m => m.Id);
        Assert.All(copyEntries, e =>
        {
            Assert.Equal(byName[e.PaidByName], e.PaidById);
            Assert.All(e.Shares, x => Assert.Equal(byName[x.MemberName], x.MemberId));
        });
        // Saldi identici, per nome.
        Assert.Equal(
            (await s.Group.BalancesAsync()).Balances.Select(b => (b.MemberName, b.PaidCents, b.OwedCents, b.BalanceCents)),
            (await copy.BalancesAsync()).Balances.Select(b => (b.MemberName, b.PaidCents, b.OwedCents, b.BalanceCents)));

        // Storico: entityId, attore e snapshot citano solo id della copia.
        var dinner = copyEntries.Single(e => e.Description == "Cena al porto");
        var history = (await copy.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{dinner.Id}/history"))!;
        Assert.Equal(new[] { AuditAction.Created, AuditAction.Updated }, history.Select(h => h.Action).ToArray());
        Assert.Equal(byName["Anna"], history[0].ActorMemberId);
        Assert.Equal(byName["Bruno"], history[1].ActorMemberId);
        Assert.Equal(dinner.Id, history[1].After!.Value.GetProperty("id").GetGuid());
        Assert.Equal(byName["Anna"], history[1].After!.Value.GetProperty("paidById").GetGuid());
        Assert.Equal(byName.Values.Order(), history[1].Before!.Value.GetProperty("shares").EnumerateArray().Select(x => x.GetProperty("memberId").GetGuid()).Order());

        var copyAudit = await copy.Client().GetStringAsync("/api/audit?pageSize=500");
        var originalIds = originalMembers.Select(m => m.Id).Concat(originalEntries.Select(e => e.Id)).Append(s.Group.Id).ToList();
        // L'unico punto in cui resta l'id di partenza è il riepilogo dell'evento finale (originalGroupId).
        Assert.All(originalIds.Where(id => id != s.Group.Id), id => Assert.DoesNotContain(id.ToString(), copyAudit));
        Assert.Equal((await AuditLinesAsync(s.Group)).Count + 1, (await AuditLinesAsync(copy)).Count);

        // Nessuna riga della copia è finita nel gruppo originale (e viceversa).
        Assert.Equal(1L, await ScalarAsync<long>(app, $"SELECT count(*) FROM groups WHERE id = '{s.Group.Id}'"));
        Assert.Equal(3L, await ScalarAsync<long>(app, $"SELECT count(*) FROM members WHERE group_id = '{s.Group.Id}'"));
        Assert.Equal(5L, await ScalarAsync<long>(app, $"SELECT count(*) FROM entries WHERE group_id = '{s.Group.Id}'"));
        Assert.Equal(0L, await ScalarAsync<long>(app,
            "SELECT count(*) FROM entry_shares s JOIN entries e ON e.id = s.entry_id JOIN members m ON m.id = s.member_id WHERE m.group_id <> e.group_id"));
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM entries e JOIN members m ON m.id = e.paid_by_id WHERE m.group_id <> e.group_id"));

        // La copia si può copiare ancora; il suo backup con gli stessi id, nella stessa istanza, è di nuovo 409.
        Assert.Equal(HttpStatusCode.Conflict, (await RestoreAsync(app, await BackupTextAsync(app, copy.Id))).StatusCode);
        await RestoredAsync(app, await BackupTextAsync(app, copy.Id), newIds: true);
    }

    [Fact]
    public async Task Restore_remaps_reverts_event_id_and_batch_id()
    {
        await using var source = new TestApp();
        var s = await SampleAsync(source);
        var backup = await BackupNodeAsync(source, s.Group.Id);
        var events = backup["auditEvents"]!.AsArray();
        var target = events.Select(e => e!.AsObject()).First(e => (string?)e["entityId"] == s.Dinner.Id.ToString() && (string?)e["action"] == "updated");
        var targetId = (long)target["id"]!;
        var batch = Guid.NewGuid();
        target["batchId"] = batch.ToString();
        var revert = JsonNode.Parse(target.ToJsonString())!.AsObject();
        revert["id"] = events.Max(e => (long)e!["id"]!) + 10;
        revert["action"] = "reverted";
        revert["revertsEventId"] = targetId;
        (revert["before"], revert["after"]) = (revert["after"]!.DeepClone(), revert["before"]!.DeepClone());
        // In disordine nel file: conta l'id, non la posizione.
        events.Insert(0, revert);

        foreach (var newIds in new[] { false, true })
        {
            await using var app = new TestApp();
            // Qualche evento prima: gli id dello storico ripristinato non coincidono con quelli del file.
            var other = await app.CreateGroupAsync("Altro");
            await other.AddMemberAsync("Zoe");
            var (_, restored) = await RestoredAsync(app, backup.ToJsonString(), newIds);

            var all = (await restored.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=500"))!.Items;
            var reverted = Assert.Single(all, e => e.Action == AuditAction.Reverted);
            var original = Assert.Single(all, e => e.Id == reverted.RevertsEventId);
            Assert.Equal(AuditAction.Updated, original.Action);
            Assert.NotEqual(targetId, original.Id);
            Assert.Equal(original.EntityId, reverted.EntityId);
            Assert.NotNull(original.BatchId);
            Assert.Equal(original.BatchId, reverted.BatchId);
            Assert.Equal(newIds, original.BatchId != batch);
            // L'evento che annulla viene dopo tutti gli altri del file, prima di quello finale dell'amministrazione.
            Assert.Equal(reverted.Id, all[1].Id);
        }
    }

    [Fact]
    public async Task Restore_never_attaches_rows_to_another_group()
    {
        await using var app = new TestApp();
        var s = await SampleAsync(app);
        var victim = await app.CreateGroupAsync("Vittima");
        var vera = await victim.AddMemberAsync("Vera");
        var victimEntry = await victim.AddEntryAsync(Requests.Expense(vera.Id, 500, vera.Id));
        var victimBalances = JsonSerializer.Serialize(await victim.BalancesAsync());
        var victimAudit = await AuditLinesAsync(victim);

        await using var elsewhere = new TestApp();
        var template = await BackupNodeAsync(elsewhere, (await SampleAsync(elsewhere, "Estraneo")).Group.Id);

        JsonObject Fresh() => JsonNode.Parse(template.ToJsonString())!.AsObject();

        // 1. Stesso id di un gruppo che esiste: 409, anche se tutto il resto è nuovo.
        var sameGroup = Fresh();
        sameGroup["group"]!["id"] = victim.Id.ToString();
        foreach (var e in sameGroup["auditEvents"]!.AsArray().Where(e => (string?)e!["entityType"] == "group")) e!["entityId"] = victim.Id.ToString();
        var res = await RestoreAsync(app, sameGroup.ToJsonString());
        Assert.Equal((HttpStatusCode.Conflict, BackupProblemCodes.GroupExists), (res.StatusCode, await ProblemCodeAsync(res)));

        // 2. Un membro con l'id di un membro di un altro gruppo.
        var sameMember = template.ToJsonString().Replace((string)template["members"]![0]!["id"]!, vera.Id.ToString());
        res = await RestoreAsync(app, sameMember);
        Assert.Equal((HttpStatusCode.Conflict, BackupProblemCodes.IdsInUse), (res.StatusCode, await ProblemCodeAsync(res)));

        // 3. Un pagante o una quota che citano il membro di un altro gruppo: non sono membri del backup.
        var foreignPayer = Fresh();
        foreignPayer["entries"]![0]!["paidById"] = vera.Id.ToString();
        Assert.Contains("non è tra i membri del backup", await ValidationMessagesAsync(await RestoreAsync(app, foreignPayer.ToJsonString())));
        var foreignShare = Fresh();
        foreignShare["entries"]![0]!["shares"]![0]!["memberId"] = vera.Id.ToString();
        Assert.Contains("non è nel backup", await ValidationMessagesAsync(await RestoreAsync(app, foreignShare.ToJsonString())));
        var foreignKey = Fresh();
        foreignKey["memberKeys"]![0]!["memberId"] = vera.Id.ToString();
        Assert.Contains("non è tra i membri del backup", await ValidationMessagesAsync(await RestoreAsync(app, foreignKey.ToJsonString())));

        // 4. Un movimento con l'id di un movimento di un altro gruppo.
        var sameEntry = Fresh();
        sameEntry["entries"]![0]!["id"] = victimEntry.Id.ToString();
        res = await RestoreAsync(app, sameEntry.ToJsonString());
        Assert.Equal((HttpStatusCode.Conflict, BackupProblemCodes.IdsInUse), (res.StatusCode, await ProblemCodeAsync(res)));

        // 5. Lo storico che cita il movimento, il membro o il gruppo di un altro gruppo.
        var citesEntry = Fresh();
        citesEntry["auditEvents"]!.AsArray().First(e => (string?)e!["entityType"] == "entry")!["entityId"] = victimEntry.Id.ToString();
        res = await RestoreAsync(app, citesEntry.ToJsonString());
        Assert.Equal((HttpStatusCode.Conflict, BackupProblemCodes.IdsInUse), (res.StatusCode, await ProblemCodeAsync(res)));
        var citesActor = Fresh();
        citesActor["auditEvents"]![0]!["actorMemberId"] = vera.Id.ToString();
        res = await RestoreAsync(app, citesActor.ToJsonString());
        Assert.Equal((HttpStatusCode.Conflict, BackupProblemCodes.IdsInUse), (res.StatusCode, await ProblemCodeAsync(res)));
        var citesGroup = Fresh();
        citesGroup["auditEvents"]!.AsArray().First(e => (string?)e!["entityType"] == "group")!["entityId"] = victim.Id.ToString();
        Assert.Contains("l'id del gruppo del backup", await ValidationMessagesAsync(await RestoreAsync(app, citesGroup.ToJsonString())));

        // 6. Un campo groupId infilato nelle righe non conta nulla: vale solo il gruppo creato dal ripristino.
        var injected = Fresh();
        foreach (var part in new[] { "members", "entries", "auditEvents", "memberKeys" })
            foreach (var row in injected[part]!.AsArray()) row!["groupId"] = victim.Id.ToString();
        var (ok, _) = await RestoredAsync(app, injected.ToJsonString());

        // Con id nuovi anche i casi 4 e 5 passano, ma senza toccare l'altro gruppo: ogni id viene rigenerato.
        var (copy, copyGroup) = await RestoredAsync(app, citesEntry.ToJsonString(), newIds: true);
        Assert.DoesNotContain(victimEntry.Id.ToString(), await copyGroup.Client().GetStringAsync("/api/audit?pageSize=500"));

        // Il gruppo "vittima" e quello originale sono rimasti com'erano.
        Assert.Equal(victimBalances, JsonSerializer.Serialize(await victim.BalancesAsync()));
        Assert.Equal(victimAudit, await AuditLinesAsync(victim));
        Assert.Equal(1L, await ScalarAsync<long>(app, $"SELECT count(*) FROM members WHERE group_id = '{victim.Id}'"));
        Assert.Equal(1L, await ScalarAsync<long>(app, $"SELECT count(*) FROM entries WHERE group_id = '{victim.Id}'"));
        Assert.Equal(4L, await ScalarAsync<long>(app, "SELECT count(*) FROM groups"));
        Assert.Equal(3L, await ScalarAsync<long>(app, $"SELECT count(*) FROM members WHERE group_id = '{s.Group.Id}'"));
        Assert.Equal(0L, await ScalarAsync<long>(app,
            $"SELECT count(*) FROM audit_events WHERE group_id NOT IN ('{s.Group.Id}', '{victim.Id}', '{ok.Group.Id}', '{copy.Group.Id}')"));
    }

    // --- File non validi ------------------------------------------------------------------------

    [Theory]
    [InlineData("", "non è un JSON valido")]
    [InlineData("{", "non è un JSON valido")]
    [InlineData("[]", "non è un backup di PandaCount")]
    [InlineData("\"backup\"", "non è un backup di PandaCount")]
    [InlineData("{}", "non è un backup di PandaCount")]
    [InlineData("{\"format\":\"altro\",\"formatVersion\":1}", "non è un backup di PandaCount")]
    [InlineData("{\"format\":\"pandacount-backup\"}", "formatVersion")]
    [InlineData("{\"format\":\"pandacount-backup\",\"formatVersion\":\"1\"}", "formatVersion")]
    [InlineData("{\"format\":\"pandacount-backup\",\"formatVersion\":2,\"group\":{}}", "Versione del formato non supportata: 2")]
    [InlineData("{\"format\":\"pandacount-backup\",\"formatVersion\":0}", "Versione del formato non supportata: 0")]
    [InlineData("{\"format\":\"pandacount-backup\",\"formatVersion\":1}", "manca il gruppo")]
    [InlineData("{\"format\":\"pandacount-backup\",\"formatVersion\":1,\"group\":{},\"members\":{}}", "members")]
    public async Task Files_that_are_not_a_backup_are_rejected(string body, string expected)
    {
        await using var app = new TestApp();
        Assert.Contains(expected, await ValidationMessagesAsync(await RestoreAsync(app, body)));
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM groups"));
    }

    public static TheoryData<string, string> Mutations => new()
    {
        // Gruppo
        { "group.id=\"non-un-uuid\"", "«id» mancante o non valido" },
        { "group.id=\"00000000-0000-0000-0000-000000000000\"", "«id» mancante o non valido" },
        { "group.name=\"  \"", "«name» è vuoto" },
        { "group.name=\"" + new string('x', 101) + "\"", "supera i 100 caratteri" },
        { "group.name=\"a\\u0000b\"", "caratteri non ammessi" },
        { "group.currency=\"eur\"", "tre lettere maiuscole" },
        { "group.currency=\"EURO\"", "supera i 3 caratteri" },
        { "group.createdAt=\"ieri\"", "non è una data e ora valida" },
        { "group.createdAt=\"1850-01-01T00:00:00Z\"", "non è una data e ora valida" },
        { "group.archivedAt=12", "non è una data e ora valida" },
        // Membri
        { "members[0].name=null", "manca «name»" },
        { "members[0].name=7", "deve essere un testo" },
        { "members[0].name=\"\\ud800\"", "caratteri non ammessi" },
        { "members[1].name=\"Anna\"", "compare più volte" },
        { "members[1].id=@members[0].id", "compare più volte tra i membri" },
        { "members[0]=\"Anna\"", "non è un oggetto JSON" },
        // Dati di pagamento (members[1] è Bruno, che li ha)
        { "members[1].payment=\"IBAN\"", "«payment» non è un oggetto JSON" },
        { "members[1].payment.iban=\"GB82WEST12345698765433\"", "L'IBAN non è valido" },
        { "members[1].payment.iban=82", "«payment.iban» deve essere un testo" },
        { "members[1].payment.paypalMe=\"bruno 82\"", "solo lettere e cifre" },
        { "members[1].payment.note=\"" + new string('x', 201) + "\"", "al massimo 200 caratteri" },
        { "members[1].payment.note=\"riga\\nnuova\"", "caratteri non ammessi" },
        // Chiavi
        { "memberKeys[0].keyHash=\"abc\"", "hash SHA-256" },
        { "memberKeys[0].keyHash=\"" + Convert.ToBase64String(new byte[33]) + "\"", "hash SHA-256" },
        { "memberKeys[0].keyHash=null", "hash SHA-256" },
        { "memberKeys[0].memberId=\"" + "11111111-1111-4111-8111-111111111111" + "\"", "non è tra i membri del backup" },
        { "memberKeys[0].label=\"" + new string('x', 61) + "\"", "supera i 60 caratteri" },
        // Movimenti
        { "entries[0].date=\"01/12/2026\"", "data mancante o non valida" },
        { "entries[0].date=\"0001-01-01\"", "data mancante o non valida" },
        { "entries[0].type=\"regalo\"", "«type» mancante o sconosciuto" },
        { "entries[0].description=\"\"", "«description» è vuoto" },
        { "entries[0].description=\"" + new string('x', 501) + "\"", "supera i 500 caratteri" },
        { "entries[0].description=\"riga\\nnuova\"", "caratteri non ammessi" },
        { "entries[0].category=\"" + new string('x', 101) + "\"", "supera i 100 caratteri" },
        { "entries[0].paidById=\"11111111-1111-4111-8111-111111111111\"", "non è tra i membri del backup" },
        { "entries[0].totalCents=-1", "«totalCents» deve essere un numero intero" },
        { "entries[0].totalCents=10.5", "«totalCents» deve essere un numero intero" },
        { "entries[0].totalCents=\"1001\"", "«totalCents» deve essere un numero intero" },
        { "entries[0].totalCents=100000000001", "«totalCents» deve essere un numero intero" },
        { "entries[0].totalCents=1e400", "«totalCents» deve essere un numero intero" },
        { "entries[0].totalCents=1002", "la somma delle quote" },
        { "entries[0].version=0", "«version» deve essere un numero intero" },
        { "entries[0].version=2147483648", "«version» deve essere un numero intero" },
        { "entries[0].updatedAt=null", "manca «updatedAt»" },
        { "entries[0].shares=null", "quote mancanti" },
        { "entries[0].shares[0].amountCents=-5", "«amountCents» deve essere un numero intero" },
        { "entries[0].shares[0].amountCents=1", "la somma delle quote" },
        { "entries[0].shares[1].memberId=@entries[0].shares[0].memberId", "più volte nelle quote" },
        { "entries[0].shares[0].memberId=\"11111111-1111-4111-8111-111111111111\"", "non è nel backup" },
        { "entries[0].shares[0].originalAmountCents=5", "non è in valuta estera" },
        { "entries[0].originalCurrency=\"USD\"", "valuta originale incompleta" },
        { "entries[0].exchangeRate=1.1", "valuta originale incompleta" },
        { "entries[1].originalCurrency=\"EUR\"", "è la valuta del gruppo" },
        { "entries[1].originalCurrency=\"usd\"", "tre lettere maiuscole" },
        { "entries[1].exchangeRate=0", "cambio non valido" },
        { "entries[1].exchangeRate=-1", "cambio non valido" },
        { "entries[1].exchangeRate=1000001", "cambio non valido" },
        { "entries[1].exchangeRate=0.123456789", "cambio non valido" },
        { "entries[1].exchangeRate=\"0.9225\"", "cambio non valido" },
        { "entries[1].exchangeRate=0.5", "non è il totale originale convertito" },
        { "entries[1].originalTotalCents=5001", "somma delle quote originali" },
        { "entries[1].shares[0].originalAmountCents=null", "manca «originalAmountCents»" },
        { "entries[1].id=@entries[0].id", "compare più volte tra i movimenti" },
        // Storico
        { "auditEvents[0].id=0", "«id» deve essere un numero intero" },
        { "auditEvents[1].id=@auditEvents[0].id", "compare più volte nello storico" },
        { "auditEvents[0].actor=\"\"", "«actor» è vuoto" },
        { "auditEvents[0].actor=\"" + new string('x', 101) + "\"", "supera i 100 caratteri" },
        { "auditEvents[0].action=\"hacked\"", "«action» mancante o sconosciuto" },
        { "auditEvents[0].entityType=\"token\"", "«entityType» mancante o sconosciuto" },
        { "auditEvents[0].entityId=\"" + "11111111-1111-4111-8111-111111111111" + "\"", "l'id del gruppo del backup" },
        { "auditEvents[1].entityId=\"non-un-id\"", "«entityId» deve essere l'id" },
        { "auditEvents[0].actorVerified=\"sì\"", "«actorVerified» deve essere true o false" },
        { "auditEvents[0].actorMemberId=\"x\"", "«actorMemberId» mancante o non valido" },
        { "auditEvents[0].batchId=5", "«batchId» mancante o non valido" },
        { "auditEvents[0].createdAt=null", "manca «createdAt»" },
        { "auditEvents[0].after=\"testo\"", "deve essere un oggetto JSON" },
        { "auditEvents[0].after=[1,2]", "deve essere un oggetto JSON" },
        { "auditEvents[0].after={\"name\":\"a\\u0000b\"}", "testo o numeri non validi" },
        { "auditEvents[0].after={\"a\\u0000\":1}", "testo o numeri non validi" },
        { "auditEvents[0].after={\"name\":\"\\ud800\"}", "testo o numeri non validi" },
        { "auditEvents[0].after={\"n\":1e999}", "testo o numeri non validi" },
        { "auditEvents[0].revertsEventId=@auditEvents[0].id", "non indica un evento precedente" },
        { "auditEvents[0].revertsEventId=@auditEvents[1].id", "non indica un evento precedente" },
        { "auditEvents[1].revertsEventId=999999999", "non indica un evento precedente" },
    };

    /// <summary>
    /// Ogni caso cambia un solo campo di un backup valido (percorso=valore JSON, oppure @percorso per copiare un altro
    /// campo): il ripristino risponde 400 con un messaggio che lo spiega e non crea nulla.
    /// </summary>
    [Theory]
    [MemberData(nameof(Mutations))]
    public async Task Malformed_or_inconsistent_backups_are_rejected_and_nothing_is_created(string mutation, string expected)
    {
        var template = await TemplateAsync();
        var eq = mutation.IndexOf('=');
        var (path, value) = (mutation[..eq], mutation[(eq + 1)..]);
        var valueJson = value.StartsWith('@') ? JsonPath.Raw(template, value[1..]) : value;
        var mutated = JsonPath.Replace(template, path, valueJson);

        await using var app = new TestApp();
        foreach (var newIds in new[] { false, true })
        {
            var res = await RestoreAsync(app, mutated, newIds);
            Assert.Contains(expected, await ValidationMessagesAsync(res));
        }
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT (SELECT count(*) FROM groups) + (SELECT count(*) FROM members) + (SELECT count(*) FROM audit_events)"));
    }

    private static readonly SemaphoreSlim TemplateLock = new(1, 1);
    private static string? _template;

    /// <summary>Backup valido usato come base dei casi sbagliati (creato una volta sola).</summary>
    private static async Task<string> TemplateAsync()
    {
        await TemplateLock.WaitAsync();
        try
        {
            if (_template is not null) return _template;
            await using var app = new TestApp();
            var s = await SampleAsync(app);
            var node = await BackupNodeAsync(app, s.Group.Id);
            // Ordine noto: il movimento in valuta estera è entries[1], il primo evento è la creazione del gruppo.
            var entries = node["entries"]!.AsArray();
            var usd = entries.First(e => e!["originalCurrency"] is not null)!;
            entries.Remove(usd);
            entries.Insert(1, usd);
            Assert.Null(entries[0]!["originalCurrency"]);
            Assert.Equal("group", (string?)node["auditEvents"]![0]!["entityType"]);
            Assert.Equal("member", (string?)node["auditEvents"]![1]!["entityType"]);
            return _template = node.ToJsonString();
        }
        finally
        {
            TemplateLock.Release();
        }
    }

    [Fact]
    public async Task The_unmodified_template_is_restorable()
    {
        // Se questo fallisse, i casi di Malformed_... passerebbero per il motivo sbagliato.
        await using var app = new TestApp();
        await RestoredAsync(app, await TemplateAsync());
        await RestoredAsync(app, await TemplateAsync(), newIds: true);
    }

    [Fact]
    public async Task Many_errors_are_reported_together_up_to_a_limit()
    {
        var node = JsonNode.Parse(await TemplateAsync())!.AsObject();
        var entries = node["entries"]!.AsArray();
        entries[0]!["totalCents"] = -1;
        entries[0]!["description"] = "";
        entries[1]!["type"] = "boh";
        await using var app = new TestApp();
        var errors = await ValidationMessagesAsync(await RestoreAsync(app, node.ToJsonString()));
        Assert.Contains("Movimento 1: «description» è vuoto", errors);
        Assert.Contains("Movimento 1: «totalCents»", errors);
        Assert.Contains("Movimento 2: «type»", errors);

        // Un file con migliaia di righe sbagliate non produce migliaia di messaggi.
        var template = entries[0]!.ToJsonString();
        for (var i = 0; i < 2000; i++) entries.Add(JsonNode.Parse(template));
        var res = await RestoreAsync(app, node.ToJsonString());
        var text = await res.Content.ReadAsStringAsync();
        Assert.Contains("Troppi errori", await ValidationMessagesAsync(res));
        Assert.True(text.Length < 20_000, $"Risposta di {text.Length} caratteri");
    }

    [Fact]
    public async Task Size_and_count_limits_are_enforced()
    {
        await using var app = new TestApp();
        var template = await TemplateAsync();

        // Oltre 25 MB: 413 prima ancora di leggere il JSON.
        var huge = template[..^1] + ",\"pad\":\"" + new string('x', (int)BackupService.MaxFileBytes) + "\"}";
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await RestoreAsync(app, huge)).StatusCode);
        // Anche senza Content-Length (corpo a pezzi).
        var chunked = new HttpRequestMessage(HttpMethod.Post, RestoreUrl) { Content = new StreamContent(new MemoryStream(Encoding.UTF8.GetBytes(huge))) };
        chunked.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        chunked.Headers.TransferEncodingChunked = true;
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await app.Admin().SendAsync(chunked)).StatusCode);
        // E in multipart.
        var form = new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(huge)), "file", "backup.json" } };
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await app.Admin().PostAsync(RestoreUrl, form)).StatusCode);

        // Sotto il limite di dimensione ma con troppi elementi: rifiutato subito, senza validare riga per riga.
        string WithArray(string name, int count) =>
            JsonPath.Replace(template, name, "[" + string.Join(",", Enumerable.Repeat("{}", count)) + "]");
        Assert.Contains("troppi elementi in «members»", await ValidationMessagesAsync(await RestoreAsync(app, WithArray("members", BackupService.MaxMembers + 1))));
        Assert.Contains("troppi elementi in «entries»", await ValidationMessagesAsync(await RestoreAsync(app, WithArray("entries", BackupService.MaxEntries + 1))));
        Assert.Contains("troppi elementi in «memberKeys»", await ValidationMessagesAsync(await RestoreAsync(app, WithArray("memberKeys", BackupService.MaxMemberKeys + 1))));
        Assert.Contains("troppi elementi in «auditEvents»", await ValidationMessagesAsync(await RestoreAsync(app, WithArray("auditEvents", BackupService.MaxAuditEvents + 1))));

        // Troppe quote in un movimento.
        var share = JsonPath.Raw(template, "entries[0].shares[0]");
        var manyShares = JsonPath.Replace(template, "entries[0].shares", "[" + string.Join(",", Enumerable.Repeat(share, Limits.MaxSharesPerEntry + 1)) + "]");
        Assert.Contains("troppe quote", await ValidationMessagesAsync(await RestoreAsync(app, manyShares)));

        // JSON annidato all'infinito dentro uno snapshot: non è JSON accettabile.
        var deep = JsonPath.Replace(template, "auditEvents[0].after", string.Concat(Enumerable.Repeat("{\"a\":", 200)) + "1" + new string('}', 200));
        Assert.Contains("non è un JSON valido", await ValidationMessagesAsync(await RestoreAsync(app, deep)));

        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM groups"));
    }

    [Fact]
    public async Task A_backup_with_thousands_of_entries_and_events_is_restored_in_order()
    {
        var node = JsonNode.Parse(await TemplateAsync())!.AsObject();
        var entries = node["entries"]!.AsArray();
        var events = node["auditEvents"]!.AsArray();
        var entry = entries[0]!.ToJsonString();
        var entryId = (string)entries[0]!["id"]!;
        var created = events.First(e => (string?)e!["entityId"] == entryId)!.ToJsonString();
        var nextEventId = events.Max(e => (long)e!["id"]!);
        const int extra = 4500; // più di due blocchi di INSERT dello storico
        for (var i = 0; i < extra; i++)
        {
            var id = Guid.CreateVersion7().ToString();
            entries.Add(JsonNode.Parse(entry.Replace(entryId, id)));
            var ev = JsonNode.Parse(created.Replace(entryId, id))!;
            ev["id"] = ++nextEventId;
            ev["actor"] = $"n{i}";
            events.Add(ev);
        }

        await using var app = new TestApp();
        var (result, g) = await RestoredAsync(app, node.ToJsonString());
        Assert.Equal(5 + extra, result.Entries);
        Assert.Equal(events.Count, result.AuditEvents);
        Assert.Equal(events.Count + 1L, await ScalarAsync<long>(app, "SELECT count(*) FROM audit_events"));
        // Stesso ordine del file: gli id nuovi crescono come quelli vecchi.
        Assert.Equal(string.Join(",", Enumerable.Range(0, extra).Select(i => $"n{i}")),
            await ScalarAsync<string>(app, "SELECT string_agg(actor, ',' ORDER BY id) FROM audit_events WHERE actor LIKE 'n%'"));
        Assert.Equal(0L, (await g.BalancesAsync()).Balances.Sum(b => b.BalanceCents));
    }

    [Fact]
    public async Task Text_is_trimmed_and_unknown_fields_are_ignored()
    {
        var node = JsonNode.Parse(await TemplateAsync())!.AsObject();
        node["group"]!["name"] = "  Gruppo con spazi  ";
        node["group"]!["accessTokenHash"] = Convert.ToBase64String(SHA256.HashData("token-scelto-da-chi-ha-scritto-il-file"u8));
        node["group"]!["tokenRotatedAt"] = "2020-01-01T00:00:00Z";
        node["sconosciuto"] = new JsonArray(1, 2, 3);
        node["memberKeys"]![0]!["kind"] = "link";
        node["memberKeys"]![0]!["expiresAt"] = "2999-01-01T00:00:00Z";

        await using var app = new TestApp();
        var (result, g) = await RestoredAsync(app, node.ToJsonString());
        Assert.Equal("Gruppo con spazi", result.Group.Name);
        // Il link è sempre nuovo: un hash di token scritto nel file non apre nulla.
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.ForToken("token-scelto-da-chi-ha-scritto-il-file").GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await g.Client().GetAsync("/api/me")).StatusCode);
        Assert.True(result.Group.TokenRotatedAt > DateTimeOffset.UtcNow.AddMinutes(-5));
        // Le chiavi ripristinate sono sempre chiavi di dispositivo, senza scadenza.
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'device' AND expires_at IS NULL"));
    }

    [Fact]
    public async Task Backups_without_payment_details_are_restorable_and_payment_text_is_normalized()
    {
        // Backup fatto prima dei dati di pagamento: i membri non hanno «payment».
        var old = JsonNode.Parse(await TemplateAsync())!.AsObject();
        foreach (var m in old["members"]!.AsArray()) m!.AsObject().Remove("payment");
        Assert.DoesNotContain("\"payment\"", old["members"]!.ToJsonString());

        await using var app = new TestApp();
        var (_, g) = await RestoredAsync(app, old.ToJsonString());
        Assert.All(await MembersAsync(g), m => Assert.Null(m.Payment));

        // Con i dati scritti a mano: stesse regole dell'API (spazi e maiuscole dell'IBAN, link PayPal.me intero).
        var manual = JsonNode.Parse(await TemplateAsync())!.AsObject();
        manual["members"]![1]!["payment"] = new JsonObject { ["iban"] = " gb82 west 1234 5698 7654 32 ", ["paypalMe"] = "https://paypal.me/bruno82", ["note"] = "" };
        var (_, copy) = await RestoredAsync(app, manual.ToJsonString(), newIds: true);
        Assert.Equal(new MemberPaymentDto(BrunoIban, "bruno82", null), (await MembersAsync(copy)).Single(m => m.Name == "Bruno").Payment);
    }

    [Fact]
    public async Task Restore_of_an_archived_group_keeps_it_read_only()
    {
        await using var source = new TestApp();
        var s = await SampleAsync(source);
        (await source.Admin().PutAsJsonAsync($"/api/admin/groups/{s.Group.Id}", new UpdateGroupRequest(IsArchived: true))).EnsureSuccessStatusCode();
        await using var target = new TestApp();
        var (result, g) = await RestoredAsync(target, await BackupTextAsync(source, s.Group.Id));
        Assert.True(result.Group.IsArchived);
        Assert.Equal(HttpStatusCode.Conflict, (await g.Client().PostAsJsonAsync("/api/members", new CreateMemberRequest("Nuovo"))).StatusCode);
        Assert.Equal(JsonSerializer.Serialize(await s.Group.BalancesAsync()), JsonSerializer.Serialize(await g.BalancesAsync()));
    }

    /// <summary>Sostituzioni mirate in un documento JSON, con percorsi tipo <c>entries[0].shares[1].memberId</c>.</summary>
    private static class JsonPath
    {
        public static string Raw(string json, string path) => Find(JsonNode.Parse(json)!, path).Node!.ToJsonString();

        public static string Replace(string json, string path, string valueJson)
        {
            // Il valore si inserisce come testo: così passano anche i JSON che JsonNode non saprebbe riscrivere
            // uguali (surrogati spezzati, 1e999, annidamenti profondi).
            const string marker = "\"__SEGNAPOSTO__\"";
            var root = JsonNode.Parse(json)!;
            var (parent, key, index, _) = Find(root, path);
            if (parent is JsonObject o) o[key!] = "__SEGNAPOSTO__";
            else ((JsonArray)parent!)[index] = "__SEGNAPOSTO__";
            return root.ToJsonString().Replace(marker, valueJson);
        }

        private static (JsonNode? Parent, string? Key, int Index, JsonNode? Node) Find(JsonNode root, string path)
        {
            JsonNode? parent = null;
            string? key = null;
            var index = -1;
            var node = root;
            foreach (var part in path.Split('.'))
            {
                var name = part.Contains('[') ? part[..part.IndexOf('[')] : part;
                (parent, key, index) = (node, name, -1);
                node = node![name];
                if (part.Contains('['))
                {
                    index = int.Parse(part[(part.IndexOf('[') + 1)..^1]);
                    (parent, key) = (node, null);
                    node = node![index];
                }
            }
            return (parent, key, index, node);
        }
    }
}
