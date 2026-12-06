using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>Nome protetto da una chiave segreta salvata sul dispositivo (alternativa semplice alle passkey).</summary>
public class MemberKeyTests
{
    private static string NewKey() => Secrets.GenerateToken();

    /// <summary>Client del gruppo che si presenta come un membro, con la chiave del dispositivo se c'è.</summary>
    private static HttpClient As(TestGroup g, Guid? memberId, string? key = null)
    {
        var c = g.Client(memberId);
        if (key is not null) c.DefaultRequestHeaders.Add(PandaCountHeaders.MemberKey, key);
        return c;
    }

    private static HttpRequestMessage RegisterRequest(Guid memberId, string? newKey, object? body = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{memberId}/keys")
        {
            Content = JsonContent.Create(body ?? new { }),
        };
        if (newKey is not null) req.Headers.Add(PandaCountHeaders.NewMemberKey, newKey);
        return req;
    }

    /// <summary>Protegge il nome dal "dispositivo" indicato e restituisce la chiave.</summary>
    private static async Task<string> ProtectAsync(TestGroup g, Guid memberId, string? label = null)
    {
        var key = NewKey();
        var res = await g.Client(memberId).SendAsync(RegisterRequest(memberId, key, new { label }));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        return key;
    }

    /// <summary>Crea un link personale da un dispositivo che ha già la chiave; restituisce la chiave del link.</summary>
    private static async Task<string> CreateLinkAsync(TestGroup g, Guid memberId, string deviceKey)
    {
        var linkKey = NewKey();
        var res = await As(g, memberId, deviceKey).SendAsync(RegisterRequest(memberId, linkKey, new { kind = "link" }));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        return linkKey;
    }

    /// <summary>Riscatto di un link personale: senza X-PandaCount-Member, con la chiave del link e la chiave nuova.</summary>
    private static async Task<HttpResponseMessage> RedeemAsync(TestGroup g, Guid memberId, string linkKey, string newKey, string? remoteIp = null)
    {
        var req = RegisterRequest(memberId, newKey, new { label = "Secondo dispositivo" });
        req.Headers.Add(PandaCountHeaders.MemberKey, linkKey);
        if (remoteIp is not null) req.Headers.Add(TestApp.RemoteIpHeader, remoteIp);
        return await g.Client().SendAsync(req);
    }

    private static async Task<string?> CodeAsync(HttpResponseMessage res)
    {
        Assert.Equal("application/problem+json", res.Content.Headers.ContentType?.MediaType);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
    }

    private static async Task AssertForbiddenAsync(HttpResponseMessage res, string code)
    {
        Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
        Assert.Equal(code, await CodeAsync(res));
    }

    private static async Task<List<MemberDto>> MembersAsync(HttpClient c) =>
        (await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!;

    private static async Task<List<AuditEventDto>> AuditAsync(HttpClient c, string query = "") =>
        (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=200" + query))!.Items.ToList();

    private static async Task<T> ScalarAsync<T>(TestApp app, string sql)
    {
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        return (T)(await cmd.ExecuteScalarAsync())!;
    }

    // --- Registrazione --------------------------------------------------------------------------

    [Fact]
    public async Task First_key_protects_the_name_and_only_its_hash_is_stored()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        Assert.All(await MembersAsync(g.Client()), m => Assert.False(m.IsProtected));

        var key = NewKey();
        // Basta il link del gruppo: la prima chiave la registra chi arriva per primo, anche senza aver scelto "Chi sei?".
        var res = await g.Client().SendAsync(RegisterRequest(anna.Id, key, new { label = "  Telefono di Anna " }));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var raw = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain(key, raw);
        var dto = JsonSerializer.Deserialize<MemberKeyDto>(raw, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        Assert.Equal(MemberKeyKind.Device, dto.Kind);
        Assert.Equal("Telefono di Anna", dto.Label);
        Assert.True(dto.IsCurrent);
        Assert.Null(dto.ExpiresAt);

        var members = await MembersAsync(g.Client());
        Assert.True(members.Single(m => m.Id == anna.Id).IsProtected);
        Assert.False(members.Single(m => m.Id == bruno.Id).IsProtected);
        Assert.True((await g.Client().GetFromJsonAsync<MemberDto>($"/api/members/{anna.Id}"))!.IsProtected);

        // In database c'è solo l'hash SHA-256 della chiave.
        var hash = await ScalarAsync<byte[]>(app, "SELECT key_hash FROM member_keys");
        Assert.Equal(SHA256.HashData(Encoding.UTF8.GetBytes(key)), hash);
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));

        // Evento nello storico: attore il membro, verificato; niente chiave né hash.
        var ev = (await AuditAsync(g.Client(), "&action=memberKeyAdded")).Single();
        Assert.Equal("Anna", ev.Actor);
        Assert.Equal(anna.Id, ev.ActorMemberId);
        Assert.True(ev.ActorVerified);
        Assert.Equal(AuditEntityType.Member, ev.EntityType);
        Assert.Equal(anna.Id.ToString(), ev.EntityId);
        Assert.Equal("Telefono di Anna", ev.After!.Value.GetProperty("device").GetString());
        Assert.Equal(1, ev.After!.Value.GetProperty("devices").GetInt32());
        Assert.DoesNotContain(key, ev.After!.Value.GetRawText());

        // La chiave non finisce mai nei log.
        await app.Logs.WaitForAsync(e => e.RenderMessage().Contains("Chiave di dispositivo registrata"));
        Assert.DoesNotContain(app.Logs.Events, e => e.RenderMessage().Contains(key) || e.Properties.Values.Any(p => p.ToString().Contains(key)));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("corta")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA!")] // lunghezza giusta, carattere non ammesso
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] // 44 caratteri
    public async Task New_key_must_be_a_256_bit_base64url_value_in_the_header(string? newKey)
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var res = await g.Client().SendAsync(RegisterRequest(anna.Id, newKey));
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.False((await MembersAsync(g.Client())).Single().IsProtected);
    }

    [Fact]
    public async Task Label_is_validated_and_unknown_member_is_404()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        Assert.Equal(HttpStatusCode.BadRequest,
            (await g.Client().SendAsync(RegisterRequest(anna.Id, NewKey(), new { label = new string('x', 61) }))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await g.Client().SendAsync(RegisterRequest(anna.Id, NewKey(), new { label = "a\u0000b" }))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await g.Client().SendAsync(RegisterRequest(Guid.NewGuid(), NewKey()))).StatusCode);
    }

    [Fact]
    public async Task Repeating_the_same_registration_is_idempotent()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = NewKey();
        Assert.Equal(HttpStatusCode.Created, (await g.Client().SendAsync(RegisterRequest(anna.Id, key))).StatusCode);
        // Risposta persa e richiesta ripetuta: chi presenta di nuovo la stessa chiave la possiede già.
        Assert.Equal(HttpStatusCode.OK, (await g.Client().SendAsync(RegisterRequest(anna.Id, key))).StatusCode);
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));
        Assert.Single(await AuditAsync(As(g, anna.Id, key), "&action=memberKeyAdded"));
    }

    [Fact]
    public async Task Only_one_of_two_simultaneous_first_registrations_wins()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var results = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => g.Client().SendAsync(RegisterRequest(anna.Id, NewKey()))));
        Assert.Single(results, r => r.StatusCode == HttpStatusCode.Created);
        Assert.Equal(5, results.Count(r => r.StatusCode == HttpStatusCode.Forbidden));
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));
    }

    [Fact]
    public async Task Archived_member_cannot_be_protected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        (await g.Client().PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(IsArchived: true))).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Conflict, (await g.Client().SendAsync(RegisterRequest(anna.Id, NewKey()))).StatusCode);
    }

    // --- Uso del nome ---------------------------------------------------------------------------

    [Fact]
    public async Task Protected_name_needs_its_key_and_everything_else_works_as_before()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var key = await ProtectAsync(g, anna.Id);

        // Senza chiave il nome protetto non si può usare, nemmeno in lettura.
        await AssertForbiddenAsync(await g.Client(anna.Id).GetAsync("/api/me"), ProblemCodes.MemberKeyRequired);
        await AssertForbiddenAsync(
            await g.Client(anna.Id).PostAsJsonAsync("/api/entries", Requests.Expense(bruno.Id, 1000, anna.Id, bruno.Id)),
            ProblemCodes.MemberKeyRequired);

        // Con la chiave sì, e /api/me dice che il nome è protetto.
        var me = await As(g, anna.Id, key).GetFromJsonAsync<MeDto>("/api/me");
        Assert.Equal(anna.Id, me!.Member!.Id);
        Assert.True(me.Member.IsProtected);

        // Chi non ha attivato la protezione continua come prima; anche l'ospite senza nome.
        var meBruno = await g.Client(bruno.Id).GetFromJsonAsync<MeDto>("/api/me");
        Assert.False(meBruno!.Member!.IsProtected);
        Assert.Equal(HttpStatusCode.OK, (await g.Client().GetAsync("/api/entries")).StatusCode);
        // Tutti possono tutto sui movimenti, anche su quelli che riguardano un membro protetto.
        await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id), bruno.Id);
    }

    [Fact]
    public async Task Wrong_key_is_rejected_and_rate_limited_but_the_right_key_always_passes()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "3" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);

        for (var i = 0; i < 3; i++)
            await AssertForbiddenAsync(await As(g, anna.Id, NewKey()).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);

        // Oltre il limite i tentativi con una chiave sbagliata ricevono 429 con Retry-After...
        var blocked = await As(g, anna.Id, "non-è-nemmeno-una-chiave").GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.TooManyRequests, blocked.StatusCode);
        Assert.NotNull(blocked.Headers.RetryAfter);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await As(g, anna.Id, NewKey()).GetAsync("/api/me")).StatusCode);

        // ...ma la chiave giusta passa sempre, e la richiesta senza chiave resta un 403 che non consuma tentativi.
        Assert.Equal(HttpStatusCode.OK, (await As(g, anna.Id, key).GetAsync("/api/me")).StatusCode);
        await AssertForbiddenAsync(await g.Client(anna.Id).GetAsync("/api/me"), ProblemCodes.MemberKeyRequired);

        // Le chiavi provate non finiscono nei log.
        var warning = await app.Logs.WaitForAsync(e => e.RenderMessage().Contains("Chiave del membro"));
        Assert.DoesNotContain("non-è-nemmeno", string.Join("\n", app.Logs.Events.Select(e => e.RenderMessage())));
        Assert.Equal(Serilog.Events.LogEventLevel.Warning, warning.Level);
    }

    [Fact]
    public async Task Removed_device_gets_the_key_code_even_when_its_parallel_requests_exceed_the_limit()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "3" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var phone = await ProtectAsync(g, anna.Id);
        var tablet = NewKey();
        Assert.Equal(HttpStatusCode.Created, (await As(g, anna.Id, phone).SendAsync(RegisterRequest(anna.Id, tablet))).StatusCode);
        var keys = (await As(g, anna.Id, phone).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!;
        (await As(g, anna.Id, phone).DeleteAsync($"/api/members/{anna.Id}/keys/{keys.Single(k => !k.IsCurrent).Id}")).EnsureSuccessStatusCode();

        // Il tablet, tolto dall'elenco, apre l'app: più richieste insieme con la chiave che non vale più.
        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => As(g, anna.Id, tablet).GetAsync("/api/me")));
        Assert.Equal(3, responses.Count(r => r.StatusCode == HttpStatusCode.Forbidden));
        Assert.Equal(5, responses.Count(r => r.StatusCode == HttpStatusCode.TooManyRequests));
        // Qualunque risposta arrivi per prima dice al dispositivo che la chiave va eliminata: anche il 429.
        foreach (var r in responses)
        {
            Assert.Equal(ProblemCodes.MemberKeyInvalid, await CodeAsync(r));
            if (r.StatusCode == HttpStatusCode.TooManyRequests) Assert.NotNull(r.Headers.RetryAfter);
        }
        // Senza chiave (come fa il dispositivo dopo averla eliminata) il limite non c'entra più.
        await AssertForbiddenAsync(await g.Client(anna.Id).GetAsync("/api/me"), ProblemCodes.MemberKeyRequired);
        Assert.Equal(HttpStatusCode.OK, (await g.Client().GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task A_key_for_a_name_that_is_not_protected_is_rejected_without_consuming_attempts()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "2" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        // Chiave rimasta su un dispositivo dopo un reset: il server dice che non vale più, sempre con 403.
        for (var i = 0; i < 5; i++)
            await AssertForbiddenAsync(await As(g, anna.Id, NewKey()).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Last_use_is_recorded()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        await ExecuteAsync(app, "UPDATE member_keys SET last_used_at = now() - interval '2 days'");
        (await As(g, anna.Id, key).GetAsync("/api/me")).EnsureSuccessStatusCode();
        var keys = await As(g, anna.Id, key).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys");
        Assert.True(keys!.Single().LastUsedAt > DateTimeOffset.UtcNow.AddMinutes(-5));
    }

    private static async Task ExecuteAsync(TestApp app, string sql)
    {
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }

    // --- Altre chiavi ---------------------------------------------------------------------------

    [Fact]
    public async Task Second_key_needs_a_valid_key_of_the_same_member()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var key = await ProtectAsync(g, anna.Id, "Telefono");
        var brunoKey = await ProtectAsync(g, bruno.Id);

        // Chi ha solo il link del gruppo non aggiunge chiavi a un nome già protetto.
        await AssertForbiddenAsync(await g.Client().SendAsync(RegisterRequest(anna.Id, NewKey())), ProblemCodes.MemberKeyRequired);
        // Nemmeno un altro membro protetto, con la propria chiave valida.
        await AssertForbiddenAsync(await As(g, bruno.Id, brunoKey).SendAsync(RegisterRequest(anna.Id, NewKey())), ProblemCodes.MemberKeyRequired);
        // Con X-PandaCount-Member del membro protetto ma senza chiave risponde già il controllo d'accesso.
        await AssertForbiddenAsync(await g.Client(anna.Id).SendAsync(RegisterRequest(anna.Id, NewKey())), ProblemCodes.MemberKeyRequired);

        var second = NewKey();
        var res = await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, second, new { label = "Tablet" }));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        Assert.False((await res.Content.ReadFromJsonAsync<MemberKeyDto>())!.IsCurrent);

        // Tutte e due le chiavi valgono; l'elenco le mostra solo a chi ne ha una.
        var keys = await As(g, anna.Id, second).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys");
        Assert.Equal(["Telefono", "Tablet"], keys!.Select(k => k.Label));
        Assert.Equal([false, true], keys!.Select(k => k.IsCurrent));
        await AssertForbiddenAsync(await g.Client().GetAsync($"/api/members/{anna.Id}/keys"), ProblemCodes.MemberKeyRequired);
        await AssertForbiddenAsync(await As(g, bruno.Id, brunoKey).GetAsync($"/api/members/{anna.Id}/keys"), ProblemCodes.MemberKeyRequired);

        var events = await AuditAsync(g.Client(), $"&action=memberKeyAdded&entityId={anna.Id}");
        Assert.Equal(2, events.Count);
        Assert.Equal(2, events[0].After!.Value.GetProperty("devices").GetInt32());
    }

    [Fact]
    public async Task Devices_per_member_are_capped()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        for (var i = 1; i < PandaCount.Api.Services.MemberKeyService.MaxDeviceKeys; i++)
            Assert.Equal(HttpStatusCode.Created, (await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, NewKey()))).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, NewKey()))).StatusCode);
    }

    [Fact]
    public async Task Removing_keys_needs_a_valid_key_and_the_last_one_unprotects_the_name()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var first = await ProtectAsync(g, anna.Id, "Telefono");
        var second = NewKey();
        (await As(g, anna.Id, first).SendAsync(RegisterRequest(anna.Id, second, new { label = "Tablet" }))).EnsureSuccessStatusCode();
        var keys = (await As(g, anna.Id, first).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!;
        var telefono = keys.Single(k => k.Label == "Telefono");
        var tablet = keys.Single(k => k.Label == "Tablet");

        await AssertForbiddenAsync(await g.Client().DeleteAsync($"/api/members/{anna.Id}/keys/{tablet.Id}"), ProblemCodes.MemberKeyRequired);
        Assert.Equal(HttpStatusCode.NotFound, (await As(g, anna.Id, first).DeleteAsync($"/api/members/{anna.Id}/keys/{Guid.NewGuid()}")).StatusCode);

        // Il telefono toglie il tablet: la chiave del tablet smette subito di valere.
        Assert.Equal(HttpStatusCode.NoContent, (await As(g, anna.Id, first).DeleteAsync($"/api/members/{anna.Id}/keys/{tablet.Id}")).StatusCode);
        await AssertForbiddenAsync(await As(g, anna.Id, second).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);
        Assert.True((await MembersAsync(g.Client())).Single().IsProtected);

        // Con un link personale in sospeso, tolto l'ultimo dispositivo spariscono anche i link: il nome non è più protetto.
        await CreateLinkAsync(g, anna.Id, first);
        Assert.Equal(HttpStatusCode.NoContent, (await As(g, anna.Id, first).DeleteAsync($"/api/members/{anna.Id}/keys/{telefono.Id}")).StatusCode);
        Assert.False((await MembersAsync(g.Client())).Single().IsProtected);
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!);

        var removed = await AuditAsync(g.Client(), "&action=memberKeyRemoved");
        Assert.Equal(2, removed.Count);
        Assert.All(removed, e => Assert.True(e.ActorVerified));
        Assert.Equal("Telefono", removed[0].Before!.Value.GetProperty("device").GetString());
        Assert.Equal(0, removed[0].After!.Value.GetProperty("devices").GetInt32());
    }

    // --- Link personale -------------------------------------------------------------------------

    [Fact]
    public async Task Personal_link_key_registers_one_new_device_and_then_stops_working()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        var linkKey = await CreateLinkAsync(g, anna.Id, key);

        var listed = (await As(g, anna.Id, key).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!;
        var link = listed.Single(k => k.Kind == MemberKeyKind.Link);
        Assert.InRange(link.ExpiresAt!.Value, DateTimeOffset.UtcNow.AddDays(6), DateTimeOffset.UtcNow.AddDays(8));

        // La chiave del link non è una chiave di dispositivo: da sola non fa usare il nome.
        await AssertForbiddenAsync(await As(g, anna.Id, linkKey).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);
        // E il link personale non protegge il nome da solo: un link non crea altri link.
        var nested = RegisterRequest(anna.Id, NewKey(), new { kind = "link" });
        nested.Headers.Add(PandaCountHeaders.MemberKey, linkKey);
        await AssertForbiddenAsync(await g.Client().SendAsync(nested), ProblemCodes.MemberKeyRequired);

        // Il secondo dispositivo apre il link: registra una chiave tutta sua e il link si consuma.
        var deviceKey = NewKey();
        var res = await RedeemAsync(g, anna.Id, linkKey, deviceKey);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var me = await As(g, anna.Id, deviceKey).GetFromJsonAsync<MeDto>("/api/me");
        Assert.Equal("Anna", me!.Member!.Name);
        Assert.Equal(HttpStatusCode.OK, (await As(g, anna.Id, key).GetAsync("/api/me")).StatusCode);

        // Richiesta ripetuta dallo stesso dispositivo (risposta persa): la sua chiave è già registrata.
        Assert.Equal(HttpStatusCode.OK, (await RedeemAsync(g, anna.Id, linkKey, deviceKey)).StatusCode);
        // Chiunque altro riapra lo stesso link viene rifiutato.
        await AssertForbiddenAsync(await RedeemAsync(g, anna.Id, linkKey, NewKey()), ProblemCodes.MemberKeyInvalid);

        var after = (await As(g, anna.Id, key).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!;
        Assert.Equal(2, after.Count);
        Assert.All(after, k => Assert.Equal(MemberKeyKind.Device, k.Kind));

        var added = (await AuditAsync(g.Client(), "&action=memberKeyAdded")).First();
        Assert.True(added.After!.Value.GetProperty("viaLink").GetBoolean());
        Assert.True(added.ActorVerified);
        Assert.Equal("Anna", added.Actor);
    }

    [Fact]
    public async Task Personal_link_expires_and_wrong_link_keys_are_rate_limited()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "2" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        var linkKey = await CreateLinkAsync(g, anna.Id, key);
        await ExecuteAsync(app, "UPDATE member_keys SET expires_at = now() - interval '1 minute' WHERE kind = 'link'");

        await AssertForbiddenAsync(await RedeemAsync(g, anna.Id, linkKey, NewKey(), "192.0.2.50"), ProblemCodes.MemberKeyInvalid);
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'link'"));
        await AssertForbiddenAsync(await RedeemAsync(g, anna.Id, NewKey(), NewKey(), "192.0.2.50"), ProblemCodes.MemberKeyInvalid);
        var blocked = await RedeemAsync(g, anna.Id, NewKey(), NewKey(), "192.0.2.50");
        Assert.Equal(HttpStatusCode.TooManyRequests, blocked.StatusCode);
        Assert.NotNull(blocked.Headers.RetryAfter);
        Assert.Equal("application/problem+json", blocked.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task Personal_links_need_a_protected_name_and_are_capped()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        // Nome non protetto: niente link personali.
        Assert.Equal(HttpStatusCode.Conflict,
            (await g.Client(anna.Id).SendAsync(RegisterRequest(anna.Id, NewKey(), new { kind = "link" }))).StatusCode);
        var key = await ProtectAsync(g, anna.Id);
        for (var i = 0; i < PandaCount.Api.Services.MemberKeyService.MaxPendingLinks; i++) await CreateLinkAsync(g, anna.Id, key);
        Assert.Equal(HttpStatusCode.Conflict,
            (await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, NewKey(), new { kind = "link" }))).StatusCode);
        // La creazione dei link non è un evento dello storico (lo è il dispositivo che poi si registra).
        Assert.Single(await AuditAsync(g.Client(), "&action=memberKeyAdded"));
    }

    // --- Permessi sui membri protetti -----------------------------------------------------------

    [Fact]
    public async Task Protected_member_is_renamed_archived_or_deleted_only_by_itself()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");
        var key = await ProtectAsync(g, anna.Id);
        var carlaKey = await ProtectAsync(g, carla.Id);

        // Ospite, altro membro e altro membro protetto (verificato): tutti rifiutati.
        foreach (var other in new[] { g.Client(), g.Client(bruno.Id), As(g, carla.Id, carlaKey) })
        {
            await AssertForbiddenAsync(await other.PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(Name: "Presa")), ProblemCodes.MemberProtected);
            await AssertForbiddenAsync(await other.PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(IsArchived: true)), ProblemCodes.MemberProtected);
            await AssertForbiddenAsync(await other.DeleteAsync($"/api/members/{anna.Id}"), ProblemCodes.MemberProtected);
        }
        var unchanged = (await MembersAsync(g.Client())).Single(m => m.Id == anna.Id);
        Assert.Equal("Anna", unchanged.Name);
        Assert.False(unchanged.IsArchived);

        // I membri non protetti restano modificabili da tutti, come sempre.
        (await As(g, anna.Id, key).PutAsJsonAsync($"/api/members/{bruno.Id}", new UpdateMemberRequest(Name: "Bruno B."))).EnsureSuccessStatusCode();

        // Il membro protetto, con la sua chiave, fa tutto.
        var self = As(g, anna.Id, key);
        var renamed = await (await self.PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(Name: "Anna R."))).Content.ReadFromJsonAsync<MemberDto>();
        Assert.Equal("Anna R.", renamed!.Name);
        Assert.True(renamed.IsProtected);
        (await self.PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(IsArchived: true))).EnsureSuccessStatusCode();
        // Archiviato ma ancora protetto: lo riattiva solo lui.
        await AssertForbiddenAsync(await g.Client().PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(IsArchived: false)), ProblemCodes.MemberProtected);
        (await self.PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(IsArchived: false))).EnsureSuccessStatusCode();

        // Lo snapshot nello storico non cambia forma: niente stato di protezione, attore verificato.
        var updated = (await AuditAsync(g.Client(), $"&action=updated&entityId={anna.Id}")).Last();
        Assert.True(updated.ActorVerified);
        Assert.False(updated.After!.Value.TryGetProperty("isProtected", out _));

        Assert.Equal(HttpStatusCode.NoContent, (await self.DeleteAsync($"/api/members/{anna.Id}")).StatusCode);
        Assert.DoesNotContain(await MembersAsync(g.Client()), m => m.Id == anna.Id);
        // Con il membro spariscono le sue chiavi.
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));
    }

    // --- Amministrazione ------------------------------------------------------------------------

    [Fact]
    public async Task Admin_lists_members_and_resets_keys()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("bruno");
        var key = await ProtectAsync(g, anna.Id);
        (await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, NewKey()))).EnsureSuccessStatusCode();
        var linkKey = await CreateLinkAsync(g, anna.Id, key);

        // Serve il token di amministrazione.
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync($"/api/admin/groups/{g.Id}/members")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await As(g, anna.Id, key).DeleteAsync($"/api/admin/groups/{g.Id}/members/{anna.Id}/keys")).StatusCode);

        var members = await app.Admin().GetFromJsonAsync<List<AdminMemberDto>>($"/api/admin/groups/{g.Id}/members");
        Assert.Equal(["Anna", "bruno"], members!.Select(m => m.Name));
        Assert.Equal([2, 0], members!.Select(m => m.KeyCount));
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().GetAsync($"/api/admin/groups/{Guid.NewGuid()}/members")).StatusCode);

        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{anna.Id}/keys")).StatusCode);
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));

        // Il nome torna non protetto: senza chiave si usa di nuovo, la vecchia chiave riceve il 403 che riporta a "Chi sei?".
        Assert.False((await MembersAsync(g.Client())).Single(m => m.Id == anna.Id).IsProtected);
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        await AssertForbiddenAsync(await As(g, anna.Id, key).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);
        // Il link personale in sospeso non vale più, e il nome si può proteggere di nuovo (primo che arriva).
        Assert.Equal(HttpStatusCode.Created, (await RedeemAsync(g, anna.Id, linkKey, NewKey())).StatusCode);
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'device'"));

        var reset = (await AuditAsync(g.Client(), "&action=memberKeysReset")).Single();
        Assert.Equal("admin", reset.Actor);
        Assert.False(reset.ActorVerified);
        Assert.Equal(anna.Id.ToString(), reset.EntityId);
        Assert.Equal(2, reset.Before!.Value.GetProperty("devices").GetInt32());
        Assert.Equal(0, reset.After!.Value.GetProperty("devices").GetInt32());

        // Azzerare un membro senza chiavi non fa nulla (e non scrive eventi); membro inesistente: 404.
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{bruno.Id}/keys")).StatusCode);
        Assert.Single(await AuditAsync(g.Client(), "&action=memberKeysReset"));
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{Guid.NewGuid()}/keys")).StatusCode);
    }

    [Fact]
    public async Task After_admin_reset_anyone_can_manage_the_member_again()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        await ProtectAsync(g, anna.Id);
        await AssertForbiddenAsync(await g.Client().PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(Name: "A")), ProblemCodes.MemberProtected);
        (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{anna.Id}/keys")).EnsureSuccessStatusCode();
        (await g.Client().PutAsJsonAsync($"/api/members/{anna.Id}", new UpdateMemberRequest(Name: "A"))).EnsureSuccessStatusCode();
    }

    [Fact]
    public async Task Rotating_the_group_link_keeps_device_keys_and_drops_pending_personal_links()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        await CreateLinkAsync(g, anna.Id, key);

        var rotated = await (await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null)).Content.ReadFromJsonAsync<GroupLinkDto>();
        var g2 = g with { Token = rotated!.AccessToken };

        // Il link vecchio non apre più nulla, nemmeno con la chiave giusta.
        Assert.Equal(HttpStatusCode.Unauthorized, (await As(g, anna.Id, key).GetAsync("/api/me")).StatusCode);
        // Con il link nuovo il dispositivo già protetto ritrova il proprio nome; gli altri restano fuori dal nome.
        Assert.Equal(HttpStatusCode.OK, (await As(g2, anna.Id, key).GetAsync("/api/me")).StatusCode);
        await AssertForbiddenAsync(await g2.Client(anna.Id).GetAsync("/api/me"), ProblemCodes.MemberKeyRequired);
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'link'"));
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'device'"));
    }

    [Fact]
    public async Task Rotating_the_group_link_is_atomic_with_dropping_personal_links()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var key = await ProtectAsync(g, anna.Id);
        await CreateLinkAsync(g, anna.Id, key);

        // L'eliminazione dei link personali fallisce (qui per un trigger): il link del gruppo non deve cambiare.
        await ExecuteAsync(app, """
            CREATE FUNCTION test_refuse_link_delete() RETURNS trigger AS $$
            BEGIN RAISE EXCEPTION 'eliminazione rifiutata dal test'; END $$ LANGUAGE plpgsql;
            CREATE TRIGGER test_refuse_link_delete BEFORE DELETE ON member_keys
            FOR EACH ROW WHEN (OLD.kind = 'link') EXECUTE FUNCTION test_refuse_link_delete();
            """);
        var failed = await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null);
        Assert.Equal(HttpStatusCode.InternalServerError, failed.StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await As(g, anna.Id, key).GetAsync("/api/me")).StatusCode);
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'link'"));
        Assert.Empty(await AuditAsync(g.Client(), "&action=tokenRotated"));

        // Tolto l'ostacolo, la rotazione fa entrambe le cose.
        await ExecuteAsync(app, "DROP TRIGGER test_refuse_link_delete ON member_keys; DROP FUNCTION test_refuse_link_delete();");
        (await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null)).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Unauthorized, (await As(g, anna.Id, key).GetAsync("/api/me")).StatusCode);
        Assert.Equal(0L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys WHERE kind = 'link'"));
    }

    [Fact]
    public async Task Deleting_a_group_deletes_its_member_keys()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Da eliminare");
        var other = await app.CreateGroupAsync("Resta");
        var anna = await g.AddMemberAsync("Anna");
        var zoe = await other.AddMemberAsync("Zoe");
        await ProtectAsync(g, anna.Id);
        var zoeKey = await ProtectAsync(other, zoe.Id);

        var req = new HttpRequestMessage(HttpMethod.Delete, $"/api/admin/groups/{g.Id}") { Content = JsonContent.Create(new DeleteGroupRequest("Da eliminare")) };
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().SendAsync(req)).StatusCode);
        Assert.Equal(1L, await ScalarAsync<long>(app, "SELECT count(*) FROM member_keys"));
        Assert.Equal(HttpStatusCode.OK, (await As(other, zoe.Id, zoeKey).GetAsync("/api/me")).StatusCode);
    }

    // --- Isolamento tra gruppi ------------------------------------------------------------------

    [Fact]
    public async Task Keys_are_isolated_between_groups()
    {
        await using var app = new TestApp();
        var a = await app.CreateGroupAsync("A");
        var b = await app.CreateGroupAsync("B");
        var anna = await a.AddMemberAsync("Anna");
        var bea = await b.AddMemberAsync("Bea");
        var annaKey = await ProtectAsync(a, anna.Id);
        var beaKey = await ProtectAsync(b, bea.Id);

        // Il membro di A non esiste in B: 400 come sempre, con o senza chiave.
        Assert.Equal(HttpStatusCode.BadRequest, (await As(b, anna.Id, annaKey).GetAsync("/api/me")).StatusCode);
        // La chiave di un membro di A non vale per un membro di B.
        await AssertForbiddenAsync(await As(b, bea.Id, annaKey).GetAsync("/api/me"), ProblemCodes.MemberKeyInvalid);

        // Con il link di B non si vedono, non si registrano e non si tolgono chiavi dei membri di A.
        Assert.Equal(HttpStatusCode.NotFound, (await As(b, bea.Id, beaKey).GetAsync($"/api/members/{anna.Id}/keys")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await As(b, bea.Id, beaKey).SendAsync(RegisterRequest(anna.Id, NewKey()))).StatusCode);
        var keyId = (await As(a, anna.Id, annaKey).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!.Single().Id;
        Assert.Equal(HttpStatusCode.NotFound, (await As(b, bea.Id, beaKey).DeleteAsync($"/api/members/{anna.Id}/keys/{keyId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await As(b, bea.Id, beaKey).DeleteAsync($"/api/members/{bea.Id}/keys/{keyId}")).StatusCode);

        // L'amministrazione azzera solo nel gruppo indicato.
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().DeleteAsync($"/api/admin/groups/{b.Id}/members/{anna.Id}/keys")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await As(a, anna.Id, annaKey).GetAsync("/api/me")).StatusCode);
        Assert.True((await MembersAsync(a.Client())).Single().IsProtected);

        // Lo stato "protetto" di B non dipende da A.
        (await app.Admin().DeleteAsync($"/api/admin/groups/{a.Id}/members/{anna.Id}/keys")).EnsureSuccessStatusCode();
        Assert.True((await MembersAsync(b.Client())).Single().IsProtected);
        Assert.Equal(HttpStatusCode.OK, (await As(b, bea.Id, beaKey).GetAsync("/api/me")).StatusCode);
    }

    // --- Gruppo archiviato ----------------------------------------------------------------------

    [Fact]
    public async Task Archived_group_keeps_protected_names_readable_and_refuses_new_protections()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var key = await ProtectAsync(g, anna.Id);
        var keyId = (await As(g, anna.Id, key).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!.Single().Id;
        (await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(IsArchived: true))).EnsureSuccessStatusCode();

        // Sola lettura: il membro protetto continua a usare il suo nome con la chiave; senza chiave no.
        var me = await As(g, anna.Id, key).GetFromJsonAsync<MeDto>("/api/me");
        Assert.True(me!.Group.IsArchived);
        Assert.Equal(anna.Id, me.Member!.Id);
        Assert.Equal(HttpStatusCode.OK, (await As(g, anna.Id, key).GetAsync("/api/entries")).StatusCode);
        Assert.Single((await As(g, anna.Id, key).GetFromJsonAsync<List<MemberKeyDto>>($"/api/members/{anna.Id}/keys"))!);
        await AssertForbiddenAsync(await g.Client(anna.Id).GetAsync("/api/entries"), ProblemCodes.MemberKeyRequired);

        // Nessuna nuova protezione, nessuna chiave aggiunta o tolta.
        Assert.Equal(HttpStatusCode.Conflict, (await g.Client(bruno.Id).SendAsync(RegisterRequest(bruno.Id, NewKey()))).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await As(g, anna.Id, key).SendAsync(RegisterRequest(anna.Id, NewKey()))).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await As(g, anna.Id, key).DeleteAsync($"/api/members/{anna.Id}/keys/{keyId}")).StatusCode);
        Assert.False((await MembersAsync(g.Client())).Single(m => m.Id == bruno.Id).IsProtected);

        // L'amministrazione può comunque azzerare.
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{anna.Id}/keys")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
    }

    // --- Storico --------------------------------------------------------------------------------

    [Fact]
    public async Task Audit_marks_events_of_protected_members_as_verified()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var key = await ProtectAsync(g, anna.Id);

        var byAnna = await (await As(g, anna.Id, key).PostAsJsonAsync("/api/entries", Requests.Expense(anna.Id, 1200, anna.Id, bruno.Id)))
            .Content.ReadFromJsonAsync<EntryDto>();
        var byBruno = await g.AddEntryAsync(Requests.Expense(bruno.Id, 800, anna.Id, bruno.Id), bruno.Id);
        var byGuest = await g.AddEntryAsync(Requests.Expense(bruno.Id, 500, anna.Id, bruno.Id));

        var events = await AuditAsync(g.Client(), "&entityType=entry");
        Assert.True(events.Single(e => e.EntityId == byAnna!.Id.ToString()).ActorVerified);
        Assert.False(events.Single(e => e.EntityId == byBruno.Id.ToString()).ActorVerified);
        Assert.False(events.Single(e => e.EntityId == byGuest.Id.ToString()).ActorVerified);
        Assert.True(await ScalarAsync<bool>(app, $"SELECT actor_verified FROM audit_events WHERE entity_id = '{byAnna!.Id}'"));

        // Stesso dato nella cronologia del movimento e negli export.
        var history = await g.Client().GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{byAnna.Id}/history");
        Assert.True(history!.Single().ActorVerified);
        var json = await g.Client().GetFromJsonAsync<List<AuditEventDto>>("/api/export/audit.json?entityType=entry");
        Assert.Equal(1, json!.Count(e => e.ActorVerified));
        var csv = await g.Client().GetStringAsync("/api/export/audit.csv?entityType=entry");
        var lines = csv.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.EndsWith(";Verificato", lines[0].TrimEnd('\r'));
        Assert.Equal(1, lines.Skip(1).Count(l => l.TrimEnd('\r').EndsWith(";sì")));
        Assert.Equal(2, lines.Skip(1).Count(l => l.TrimEnd('\r').EndsWith(";no")));

        // Nel log della richiesta c'è il membro verificato, mai la chiave.
        var log = await app.Logs.WaitForAsync(e => e.Properties.ContainsKey("MemberVerified"));
        Assert.Equal("\"Anna\"", log.Properties["Member"].ToString());
        Assert.DoesNotContain(app.Logs.Events, e => e.RenderMessage().Contains(key) || e.Properties.Values.Any(p => p.ToString().Contains(key)));
    }
}
