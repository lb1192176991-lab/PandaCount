using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Npgsql;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;
using Serilog.Formatting.Compact;

namespace PandaCount.Tests;

/// <summary>
/// Passkey facoltative per membro: registrazione, accesso, challenge monouso, membro protetto senza sessione,
/// isolamento tra gruppi, reset dall'amministrazione. L'autenticatore è <see cref="SoftwareAuthenticator"/>.
/// </summary>
public class PasskeyTests
{
    private const string Origin = "https://localhost";

    private static TestApp NewApp(Dictionary<string, string?>? extra = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["Passkeys:RpId"] = "localhost",
            ["Passkeys:Origins"] = Origin,
            ["Passkeys:RequestsPerMinute"] = "1000",
        };
        if (extra is not null)
            foreach (var (k, v) in extra) settings[k] = v;
        return new TestApp(settings);
    }

    /// <summary>Un browser: tiene il cookie della sessione verificata e lo rimanda, come farebbe il browser vero in HTTPS.</summary>
    private sealed class Device(TestGroup group)
    {
        public string? Cookie { get; set; }
        public string? LastSetCookie { get; private set; }

        public HttpClient Client(Guid? memberId = null)
        {
            var c = group.Client(memberId);
            if (Cookie is not null) c.DefaultRequestHeaders.Add("Cookie", Cookie);
            return c;
        }

        public void Capture(HttpResponseMessage res)
        {
            if (!res.Headers.TryGetValues("Set-Cookie", out var values)) return;
            foreach (var header in values)
            {
                LastSetCookie = header;
                var pair = header.Split(';')[0];
                Cookie = pair.EndsWith('=') ? null : pair;
            }
        }

        public async Task<PasskeyOptionsDto> OptionsAsync(string kind, Guid memberId)
        {
            var res = await Client().PostAsJsonAsync($"/api/passkeys/{kind}/options", new PasskeyMemberRequest(memberId));
            Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}: {await res.Content.ReadAsStringAsync()}");
            return (await res.Content.ReadFromJsonAsync<PasskeyOptionsDto>())!;
        }

        public async Task<HttpResponseMessage> RegisterAsync(Guid memberId, SoftwareAuthenticator authenticator, string? name = null)
        {
            var options = await OptionsAsync("register", memberId);
            var res = await Client().PostAsJsonAsync("/api/passkeys/register",
                new PasskeyRegisterRequest(options.ChallengeId, authenticator.Create(options.Options), name));
            Capture(res);
            return res;
        }

        public async Task<HttpResponseMessage> LoginAsync(Guid memberId, SoftwareAuthenticator authenticator)
        {
            var options = await OptionsAsync("login", memberId);
            var res = await Client().PostAsJsonAsync("/api/passkeys/login",
                new PasskeyLoginRequest(options.ChallengeId, authenticator.Get(options.Options)));
            Capture(res);
            return res;
        }

        public async Task<PasskeyStateDto> StateAsync() => (await Client().GetFromJsonAsync<PasskeyStateDto>("/api/passkeys"))!;
    }

    private static async Task<string?> ProblemCodeAsync(HttpResponseMessage res)
    {
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
    }

    private static async Task<long> ScalarAsync(TestApp app, string sql)
    {
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        return Convert.ToInt64(await cmd.ExecuteScalarAsync());
    }

    private static async Task ExecuteAsync(TestApp app, string sql)
    {
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }

    // --- Registrazione -------------------------------------------------------------------------

    [Fact]
    public async Task Registration_protects_the_member_and_opens_a_verified_session()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync("Vacanze");
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator { Synced = true };

        var before = await device.StateAsync();
        Assert.True(before.Enabled);
        Assert.Empty(before.ProtectedMemberIds);
        Assert.Null(before.VerifiedMemberId);

        var options = await device.OptionsAsync("register", anna.Id);
        var o = options.Options;
        Assert.Equal("localhost", o.GetProperty("rp").GetProperty("id").GetString());
        Assert.Equal("required", o.GetProperty("authenticatorSelection").GetProperty("userVerification").GetString());
        Assert.Equal("none", o.GetProperty("attestation").GetString());
        Assert.Equal(anna.Id.ToByteArray(), SoftwareAuthenticator.FromBase64Url(o.GetProperty("user").GetProperty("id").GetString()!));
        Assert.True(SoftwareAuthenticator.FromBase64Url(o.GetProperty("challenge").GetString()!).Length >= 16);

        var res = await device.Client().PostAsJsonAsync("/api/passkeys/register",
            new PasskeyRegisterRequest(options.ChallengeId, key.Create(o), "  Telefono  "));
        device.Capture(res);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var created = (await res.Content.ReadFromJsonAsync<PasskeyDto>())!;
        Assert.Equal("Telefono", created.Name);
        Assert.True(created.IsBackedUp);

        // Cookie: prefisso __Host-, HttpOnly, Secure, SameSite=Strict, Path=/, con scadenza e senza Domain.
        var cookie = device.LastSetCookie!;
        Assert.StartsWith("__Host-pandacount-pk-" + g.Id.ToString("N") + "=", cookie);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("path=/", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("expires=", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("domain=", cookie, StringComparison.OrdinalIgnoreCase);

        var after = await device.StateAsync();
        Assert.Equal([anna.Id], after.ProtectedMemberIds);
        Assert.Equal(anna.Id, after.VerifiedMemberId);
        Assert.NotNull(after.SessionExpiresAt);
        Assert.InRange(after.SessionExpiresAt!.Value, DateTimeOffset.UtcNow.AddDays(29), DateTimeOffset.UtcNow.AddDays(31));
        Assert.Equal("Telefono", Assert.Single(after.Passkeys).Name);

        // Un altro browser vede il membro protetto ma non è verificato e non vede le sue passkey.
        var other = await new Device(g).StateAsync();
        Assert.Equal([anna.Id], other.ProtectedMemberIds);
        Assert.Null(other.VerifiedMemberId);
        Assert.Empty(other.Passkeys);

        // In database: solo l'hash del cookie; nello storico: l'evento, verificato, senza dati della credenziale.
        var cookieValue = device.Cookie!.Split('=', 2)[1];
        Assert.Equal(0, await ScalarAsync(app, $"SELECT count(*) FROM passkey_sessions t WHERE t::text LIKE '%{cookieValue}%'"));
        Assert.Equal(0, await ScalarAsync(app, "SELECT count(*) FROM passkey_challenges"));
        var auditJson = await g.Client().GetStringAsync("/api/audit?action=passkeyRegistered");
        var audit = JsonSerializer.Deserialize<PagedResult<AuditEventDto>>(auditJson, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var ev = Assert.Single(audit.Items);
        Assert.Equal("Anna", ev.Actor);
        Assert.Equal(anna.Id, ev.ActorMemberId);
        Assert.True(ev.ActorVerified);
        Assert.Equal(AuditEntityType.Member, ev.EntityType);
        Assert.Equal("Telefono", ev.After!.Value.GetProperty("passkey").GetString());
        Assert.DoesNotContain(SoftwareAuthenticator.ToBase64Url(key.CredentialId), auditJson);
        Assert.DoesNotContain(cookieValue, auditJson);
    }

    [Fact]
    public async Task Registration_requires_user_verification_and_the_configured_origin()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);

        using var noUv = new SoftwareAuthenticator { UserVerified = false };
        Assert.Equal(HttpStatusCode.BadRequest, (await device.RegisterAsync(anna.Id, noUv)).StatusCode);

        using var phishing = new SoftwareAuthenticator { Origin = "https://localhost.example.org" };
        Assert.Equal(HttpStatusCode.BadRequest, (await device.RegisterAsync(anna.Id, phishing)).StatusCode);

        using var plainHttp = new SoftwareAuthenticator { Origin = "http://localhost" };
        Assert.Equal(HttpStatusCode.BadRequest, (await device.RegisterAsync(anna.Id, plainHttp)).StatusCode);

        // Risposta illeggibile: 400 di validazione, non 500.
        var options = await device.OptionsAsync("register", anna.Id);
        var garbage = await device.Client().PostAsJsonAsync("/api/passkeys/register",
            new PasskeyRegisterRequest(options.ChallengeId, JsonSerializer.SerializeToElement(new { id = 1, response = "x" })));
        Assert.Equal(HttpStatusCode.BadRequest, garbage.StatusCode);

        Assert.Null(device.Cookie);
        Assert.Empty((await device.StateAsync()).ProtectedMemberIds);
        Assert.Equal(0, await ScalarAsync(app, "SELECT count(*) FROM passkey_credentials"));
    }

    [Fact]
    public async Task First_to_arrive_claims_the_name_then_only_the_verified_member_adds_passkeys()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var annaDevice = new Device(g);
        var stranger = new Device(g);
        using var annaKey = new SoftwareAuthenticator();
        using var strangerKey = new SoftwareAuthenticator();

        // Due persone iniziano la registrazione dello stesso nome: vince chi conclude per prima.
        var first = await annaDevice.OptionsAsync("register", anna.Id);
        var second = await stranger.OptionsAsync("register", anna.Id);
        var ok = await annaDevice.Client().PostAsJsonAsync("/api/passkeys/register",
            new PasskeyRegisterRequest(first.ChallengeId, annaKey.Create(first.Options)));
        annaDevice.Capture(ok);
        Assert.Equal(HttpStatusCode.Created, ok.StatusCode);
        var late = await stranger.Client().PostAsJsonAsync("/api/passkeys/register",
            new PasskeyRegisterRequest(second.ChallengeId, strangerKey.Create(second.Options)));
        Assert.Equal(HttpStatusCode.Forbidden, late.StatusCode);

        // Da qui in poi chi non è verificato non può nemmeno iniziare.
        var begin = await stranger.Client().PostAsJsonAsync("/api/passkeys/register/options", new PasskeyMemberRequest(anna.Id));
        Assert.Equal(HttpStatusCode.Forbidden, begin.StatusCode);

        // Anna, verificata, aggiunge una seconda passkey (più passkey per membro); la stessa due volte no.
        using var second2 = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await annaDevice.RegisterAsync(anna.Id, second2, "Portatile")).StatusCode);
        var options = await annaDevice.OptionsAsync("register", anna.Id);
        Assert.Equal(2, options.Options.GetProperty("excludeCredentials").GetArrayLength());
        var duplicate = await annaDevice.Client().PostAsJsonAsync("/api/passkeys/register",
            new PasskeyRegisterRequest(options.ChallengeId, annaKey.Create(options.Options)));
        Assert.Equal(HttpStatusCode.BadRequest, duplicate.StatusCode);
        Assert.Equal(["Passkey", "Portatile"], (await annaDevice.StateAsync()).Passkeys.Select(p => p.Name));
    }

    // --- Membro protetto -----------------------------------------------------------------------

    [Fact]
    public async Task Protected_member_without_verified_session_is_rejected()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var annaDevice = new Device(g);
        using var key = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await annaDevice.RegisterAsync(anna.Id, key)).StatusCode);

        // Chi ha solo il link non può più dichiararsi Anna: né in lettura né in scrittura.
        var impostor = g.Client(anna.Id);
        var me = await impostor.GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.Forbidden, me.StatusCode);
        Assert.Equal("application/problem+json", me.Content.Headers.ContentType?.MediaType);
        Assert.Equal(AccessTokenMiddleware.PasskeyRequiredCode, await ProblemCodeAsync(me));
        var write = await impostor.PostAsJsonAsync("/api/entries", Requests.Expense(bruno.Id, 500, anna.Id, bruno.Id));
        Assert.Equal(HttpStatusCode.Forbidden, write.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await impostor.GetAsync("/api/export/audit.csv")).StatusCode);
        Assert.Equal(0, (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);

        // Un cookie inventato non vale.
        var forged = new Device(g) { Cookie = $"__Host-pandacount-pk-{g.Id:N}={new string('A', 43)}" };
        Assert.Equal(HttpStatusCode.Forbidden, (await forged.Client(anna.Id).GetAsync("/api/me")).StatusCode);

        // Anna con la sua sessione, Bruno (non protetto) e chi sta solo guardando continuano come prima.
        var asAnna = await annaDevice.Client(anna.Id).PostAsJsonAsync("/api/entries", Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        Assert.Equal(HttpStatusCode.Created, asAnna.StatusCode);
        var asBruno = await g.Client(bruno.Id).PostAsJsonAsync("/api/entries", Requests.Expense(bruno.Id, 300, anna.Id, bruno.Id));
        Assert.Equal(HttpStatusCode.Created, asBruno.StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await g.Client().PostAsJsonAsync("/api/entries", Requests.Expense(bruno.Id, 200, bruno.Id))).StatusCode);
        Assert.Equal("Anna", (await annaDevice.Client(anna.Id).GetFromJsonAsync<MeDto>("/api/me"))!.Member!.Name);
        // La sessione di Anna non verifica Bruno: con il nome di Bruno resta un evento non verificato.
        Assert.Equal(HttpStatusCode.Created,
            (await annaDevice.Client(bruno.Id).PostAsJsonAsync("/api/entries", Requests.Expense(bruno.Id, 100, bruno.Id))).StatusCode);

        // Nello storico solo gli eventi di Anna sono marcati come verificati.
        var audit = (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=entry"))!.Items;
        Assert.Equal(4, audit.Count);
        Assert.All(audit, e => Assert.Equal(e.Actor == "Anna", e.ActorVerified));
        Assert.Single(audit, e => e.ActorVerified);
        var csv = await g.Client().GetStringAsync("/api/export/audit.csv");
        Assert.Contains("Dopo;Verificato", csv);
    }

    [Fact]
    public async Task Session_expires_and_logout_closes_it()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await device.RegisterAsync(anna.Id, key)).StatusCode);
        var firstCookie = device.Cookie;

        // Esci: la sessione sparisce dal server e il cookie viene cancellato.
        var logout = await device.Client(anna.Id).PostAsync("/api/passkeys/logout", null);
        device.Capture(logout);
        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);
        Assert.Null(device.Cookie);
        Assert.Equal(0, await ScalarAsync(app, "SELECT count(*) FROM passkey_sessions"));
        // Anche chi avesse conservato il vecchio cookie non è più verificato.
        device.Cookie = firstCookie;
        Assert.Equal(HttpStatusCode.Forbidden, (await device.Client(anna.Id).GetAsync("/api/me")).StatusCode);

        // Nuovo accesso, poi la sessione scade.
        Assert.Equal(HttpStatusCode.OK, (await device.LoginAsync(anna.Id, key)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await device.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        await ExecuteAsync(app, "UPDATE passkey_sessions SET expires_at = now() - interval '1 second'");
        Assert.Equal(HttpStatusCode.Forbidden, (await device.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Null((await device.StateAsync()).VerifiedMemberId);
    }

    // --- Accesso -------------------------------------------------------------------------------

    [Fact]
    public async Task Login_on_a_new_device_with_a_synced_passkey()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        using var key = new SoftwareAuthenticator { Synced = true };
        Assert.Equal(HttpStatusCode.Created, (await new Device(g).RegisterAsync(anna.Id, key)).StatusCode);

        // Dispositivo nuovo: solo il link, nessun cookie. Con la passkey (sincronizzata) si entra.
        var phone = new Device(g);
        Assert.Equal(HttpStatusCode.Forbidden, (await phone.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        var options = await phone.OptionsAsync("login", anna.Id);
        Assert.Equal("required", options.Options.GetProperty("userVerification").GetString());
        Assert.Equal("localhost", options.Options.GetProperty("rpId").GetString());
        Assert.Equal(SoftwareAuthenticator.ToBase64Url(key.CredentialId),
            options.Options.GetProperty("allowCredentials")[0].GetProperty("id").GetString());

        var res = await phone.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(options.ChallengeId, key.Get(options.Options)));
        phone.Capture(res);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var session = (await res.Content.ReadFromJsonAsync<PasskeySessionDto>())!;
        Assert.Equal(anna.Id, session.MemberId);
        Assert.StartsWith("__Host-", phone.Cookie);
        Assert.Equal(HttpStatusCode.OK, (await phone.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.NotNull(Assert.Single((await phone.StateAsync()).Passkeys).LastUsedAt);

        // Un membro non protetto non ha niente da verificare.
        var bruno = await g.AddMemberAsync("Bruno");
        var none = await phone.Client().PostAsJsonAsync("/api/passkeys/login/options", new PasskeyMemberRequest(bruno.Id));
        Assert.Equal(HttpStatusCode.Conflict, none.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await phone.Client().PostAsJsonAsync("/api/passkeys/login/options", new PasskeyMemberRequest(Guid.NewGuid()))).StatusCode);
    }

    [Fact]
    public async Task Login_rejects_wrong_key_missing_user_verification_wrong_origin_and_cloned_counter()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        using var key = new SoftwareAuthenticator { CountsSignatures = true };
        Assert.Equal(HttpStatusCode.Created, (await new Device(g).RegisterAsync(anna.Id, key)).StatusCode);
        using var brunoKey = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await new Device(g).RegisterAsync(bruno.Id, brunoKey)).StatusCode);
        var device = new Device(g);

        // Senza verifica dell'utente (PIN, impronta...).
        key.UserVerified = false;
        Assert.Equal(HttpStatusCode.BadRequest, (await device.LoginAsync(anna.Id, key)).StatusCode);
        key.UserVerified = true;

        // Da un'altra origine (phishing).
        key.Origin = "https://evil.example";
        Assert.Equal(HttpStatusCode.BadRequest, (await device.LoginAsync(anna.Id, key)).StatusCode);
        key.Origin = Origin;

        // La passkey di Bruno non apre il nome di Anna.
        Assert.Equal(HttpStatusCode.BadRequest, (await device.LoginAsync(anna.Id, brunoKey)).StatusCode);

        // Accesso valido: il contatore sale.
        Assert.Equal(HttpStatusCode.OK, (await device.LoginAsync(anna.Id, key)).StatusCode);
        Assert.True(await ScalarAsync(app, "SELECT max(sign_count) FROM passkey_credentials") > 0);

        // Autenticatore clonato: il contatore non cresce → rifiutato.
        key.CountsSignatures = false;
        Assert.Equal(HttpStatusCode.BadRequest, (await new Device(g).LoginAsync(anna.Id, key)).StatusCode);
        key.CountsSignatures = true;
        Assert.Equal(HttpStatusCode.OK, (await new Device(g).LoginAsync(anna.Id, key)).StatusCode);

        // Chiave privata diversa con lo stesso id di credenziale: la firma non torna.
        key.ReplaceKey();
        var forged = new Device(g);
        Assert.Equal(HttpStatusCode.BadRequest, (await forged.LoginAsync(anna.Id, key)).StatusCode);
        Assert.Null(forged.Cookie);
    }

    [Fact]
    public async Task Challenge_is_single_use_and_expires()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator();

        // Registrazione: la stessa risposta inviata due volte.
        var reg = await device.OptionsAsync("register", anna.Id);
        var body = new PasskeyRegisterRequest(reg.ChallengeId, key.Create(reg.Options));
        var first = await device.Client().PostAsJsonAsync("/api/passkeys/register", body);
        device.Capture(first);
        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await device.Client().PostAsJsonAsync("/api/passkeys/register", body)).StatusCode);
        Assert.Equal(1, await ScalarAsync(app, "SELECT count(*) FROM passkey_credentials"));

        // Accesso: replay della stessa asserzione (intercettata) da un altro browser.
        var login = await device.OptionsAsync("login", anna.Id);
        var assertion = new PasskeyLoginRequest(login.ChallengeId, key.Get(login.Options));
        Assert.Equal(HttpStatusCode.OK, (await new Device(g).Client().PostAsJsonAsync("/api/passkeys/login", assertion)).StatusCode);
        var attacker = new Device(g);
        var replay = await attacker.Client().PostAsJsonAsync("/api/passkeys/login", assertion);
        attacker.Capture(replay);
        Assert.Equal(HttpStatusCode.BadRequest, replay.StatusCode);
        Assert.Null(attacker.Cookie);

        // Un'asserzione valida per una challenge non si può spendere con un'altra.
        var a = await device.OptionsAsync("login", anna.Id);
        var b = await device.OptionsAsync("login", anna.Id);
        var crossed = await attacker.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(b.ChallengeId, key.Get(a.Options)));
        Assert.Equal(HttpStatusCode.BadRequest, crossed.StatusCode);
        // ...e la challenge "b" è comunque consumata: anche la risposta giusta ora arriva tardi.
        Assert.Equal(HttpStatusCode.BadRequest,
            (await attacker.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(b.ChallengeId, key.Get(b.Options)))).StatusCode);

        // Una challenge di registrazione non vale per l'accesso, una inesistente nemmeno.
        var wrongKind = await device.OptionsAsync("register", anna.Id);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await attacker.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(wrongKind.ChallengeId, key.Get(a.Options)))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await attacker.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(Guid.NewGuid(), key.Get(a.Options)))).StatusCode);

        // Scaduta: rifiutata anche con la risposta giusta, e ripulita alla cerimonia successiva.
        var expired = await device.OptionsAsync("login", anna.Id);
        await ExecuteAsync(app, "UPDATE passkey_challenges SET expires_at = now() - interval '1 second'");
        Assert.Equal(HttpStatusCode.BadRequest,
            (await attacker.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(expired.ChallengeId, key.Get(expired.Options)))).StatusCode);
        await device.OptionsAsync("login", anna.Id);
        Assert.Equal(1, await ScalarAsync(app, "SELECT count(*) FROM passkey_challenges"));
    }

    // --- Isolamento tra gruppi -----------------------------------------------------------------

    [Fact]
    public async Task Passkeys_and_sessions_are_isolated_between_groups()
    {
        await using var app = NewApp();
        var a = await app.CreateGroupAsync("Gruppo A");
        var b = await app.CreateGroupAsync("Gruppo B");
        var annaA = await a.AddMemberAsync("Anna");
        var annaB = await b.AddMemberAsync("Anna");
        var deviceA = new Device(a);
        using var key = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await deviceA.RegisterAsync(annaA.Id, key)).StatusCode);

        // B non vede nulla di A: né membri protetti né cerimonie.
        var deviceB = new Device(b);
        var stateB = await deviceB.StateAsync();
        Assert.Empty(stateB.ProtectedMemberIds);
        Assert.Null(stateB.VerifiedMemberId);
        foreach (var kind in new[] { "register", "login" })
        {
            var res = await deviceB.Client().PostAsJsonAsync($"/api/passkeys/{kind}/options", new PasskeyMemberRequest(annaA.Id));
            Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        }

        // Il cookie di A, anche rinominato per B, con il token di B non verifica nessuno.
        var cookieValue = deviceA.Cookie!.Split('=', 2)[1];
        deviceB.Cookie = $"{deviceA.Cookie}; __Host-pandacount-pk-{b.Id:N}={cookieValue}";
        Assert.Null((await deviceB.StateAsync()).VerifiedMemberId);
        Assert.Equal(HttpStatusCode.BadRequest, (await deviceB.Client(annaA.Id).GetAsync("/api/me")).StatusCode); // membro di un altro gruppo
        deviceB.Cookie = null;

        // Una challenge di A non si conclude con il token di B.
        var loginA = await deviceA.OptionsAsync("login", annaA.Id);
        var cross = await deviceB.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(loginA.ChallengeId, key.Get(loginA.Options)));
        Assert.Equal(HttpStatusCode.BadRequest, cross.StatusCode);
        Assert.Equal(1, await ScalarAsync(app, "SELECT count(*) FROM passkey_challenges")); // non consumata dall'altro gruppo
        Assert.Equal(HttpStatusCode.OK,
            (await deviceA.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(loginA.ChallengeId, key.Get(loginA.Options)))).StatusCode);

        // La stessa credenziale non si registra in un altro gruppo (id unico in tutta l'istanza).
        var regB = await deviceB.OptionsAsync("register", annaB.Id);
        var dup = await deviceB.Client().PostAsJsonAsync("/api/passkeys/register", new PasskeyRegisterRequest(regB.ChallengeId, key.Create(regB.Options)));
        Assert.Equal(HttpStatusCode.BadRequest, dup.StatusCode);

        // Anna di B resta libera; Anna di A resta protetta. Le passkey di A non si cancellano da B.
        Assert.Equal(HttpStatusCode.OK, (await b.Client(annaB.Id).GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await a.Client(annaA.Id).GetAsync("/api/me")).StatusCode);
        var passkeyId = Assert.Single((await deviceA.StateAsync()).Passkeys).Id;
        using var keyB = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await deviceB.RegisterAsync(annaB.Id, keyB)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await deviceB.Client().DeleteAsync($"/api/passkeys/{passkeyId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().DeleteAsync($"/api/admin/groups/{b.Id}/members/{annaA.Id}/passkeys")).StatusCode);
        Assert.Single((await deviceA.StateAsync()).Passkeys);
    }

    // --- Rimozione, reset, rotazione -----------------------------------------------------------

    [Fact]
    public async Task Admin_reset_frees_the_name_and_revokes_sessions()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var wrongPerson = new Device(g);
        using var key = new SoftwareAuthenticator();
        using var key2 = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await wrongPerson.RegisterAsync(anna.Id, key)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await wrongPerson.RegisterAsync(anna.Id, key2)).StatusCode);
        await wrongPerson.OptionsAsync("login", anna.Id); // una cerimonia rimasta a metà

        // Serve il token di amministrazione, non quello del gruppo.
        var url = $"/api/admin/groups/{g.Id}/members/{anna.Id}/passkeys";
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().DeleteAsync(url)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync($"/api/admin/groups/{g.Id}/members")).StatusCode);

        var members = (await app.Admin().GetFromJsonAsync<List<AdminMemberDto>>($"/api/admin/groups/{g.Id}/members"))!;
        Assert.Equal([("Anna", 2), ("Bruno", 0)], members.Select(m => (m.Name, m.PasskeyCount)));
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().GetAsync($"/api/admin/groups/{Guid.NewGuid()}/members")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{Guid.NewGuid()}/passkeys")).StatusCode);

        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().DeleteAsync(url)).StatusCode);

        // Il nome torna libero: si sceglie senza passkey, la vecchia sessione non verifica più, le vecchie passkey non entrano.
        foreach (var table in new[] { "passkey_credentials", "passkey_sessions", "passkey_challenges" })
            Assert.Equal(0, await ScalarAsync(app, $"SELECT count(*) FROM {table}"));
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        var state = await wrongPerson.StateAsync();
        Assert.Empty(state.ProtectedMemberIds);
        Assert.Null(state.VerifiedMemberId);
        Assert.Equal(HttpStatusCode.Conflict,
            (await wrongPerson.Client().PostAsJsonAsync("/api/passkeys/login/options", new PasskeyMemberRequest(anna.Id))).StatusCode);
        // Gli eventi fatti dopo il reset con quel nome non sono più "verificati", anche con il vecchio cookie.
        await wrongPerson.Client(anna.Id).PostAsJsonAsync("/api/entries", Requests.Expense(anna.Id, 100, anna.Id));
        var entryEvent = Assert.Single((await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=entry"))!.Items);
        Assert.False(entryEvent.ActorVerified);

        // Storico: il reset è dell'amministrazione; ripeterlo non fa nulla.
        var reset = Assert.Single((await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=passkeysReset"))!.Items);
        Assert.Equal("admin", reset.Actor);
        Assert.False(reset.ActorVerified);
        Assert.Equal(anna.Id.ToString(), reset.EntityId);
        Assert.Equal("Anna", reset.Before!.Value.GetProperty("name").GetString());
        Assert.Equal(2, reset.Before!.Value.GetProperty("passkeys").GetInt32());
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().DeleteAsync(url)).StatusCode);
        Assert.Equal(1, (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=passkeysReset"))!.TotalCount);

        // La persona giusta ora può proteggere il suo nome.
        using var annaKey = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await new Device(g).RegisterAsync(anna.Id, annaKey)).StatusCode);
    }

    [Fact]
    public async Task Member_removes_own_passkeys_and_the_last_one_unprotects_the_name()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var phone = new Device(g);
        var laptop = new Device(g);
        using var phoneKey = new SoftwareAuthenticator();
        using var laptopKey = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await phone.RegisterAsync(anna.Id, phoneKey, "Telefono")).StatusCode);
        laptop.Cookie = phone.Cookie;
        Assert.Equal(HttpStatusCode.Created, (await laptop.RegisterAsync(anna.Id, laptopKey, "Portatile")).StatusCode);
        var passkeys = (await phone.StateAsync()).Passkeys;
        var phonePasskey = passkeys.Single(p => p.Name == "Telefono").Id;
        var laptopPasskey = passkeys.Single(p => p.Name == "Portatile").Id;

        // Senza sessione verificata non si toglie nulla.
        Assert.Equal(HttpStatusCode.Forbidden, (await g.Client().DeleteAsync($"/api/passkeys/{phonePasskey}")).StatusCode);

        // Tolta la passkey del telefono: la sessione aperta con quella decade, il nome resta protetto dall'altra.
        Assert.Equal(HttpStatusCode.NoContent, (await laptop.Client(anna.Id).DeleteAsync($"/api/passkeys/{phonePasskey}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await phone.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await new Device(g).LoginAsync(anna.Id, phoneKey)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await laptop.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await laptop.Client().DeleteAsync($"/api/passkeys/{phonePasskey}")).StatusCode);

        // Tolta l'ultima: il nome non è più protetto.
        var last = await laptop.Client(anna.Id).DeleteAsync($"/api/passkeys/{laptopPasskey}");
        laptop.Capture(last);
        Assert.Equal(HttpStatusCode.NoContent, last.StatusCode);
        Assert.Null(laptop.Cookie);
        Assert.Empty((await laptop.StateAsync()).ProtectedMemberIds);
        Assert.Equal(HttpStatusCode.OK, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);

        var removed = (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=passkeyRemoved"))!.Items;
        Assert.Equal(2, removed.Count);
        Assert.All(removed, e =>
        {
            Assert.Equal("Anna", e.Actor);
            Assert.True(e.ActorVerified);
            Assert.Null(e.After);
        });
        Assert.Equal(["Portatile", "Telefono"], removed.Select(e => e.Before!.Value.GetProperty("passkey").GetString()));
    }

    [Fact]
    public async Task Rotating_the_link_revokes_verified_sessions_but_keeps_passkeys()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await device.RegisterAsync(anna.Id, key)).StatusCode);

        var res = await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null);
        var link = (await res.Content.ReadFromJsonAsync<GroupLinkDto>())!;
        var rotated = new TestGroup(app, g.Id, link.AccessToken);
        var sameBrowser = new Device(rotated) { Cookie = device.Cookie };

        Assert.Equal(HttpStatusCode.Forbidden, (await sameBrowser.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Equal([anna.Id], (await sameBrowser.StateAsync()).ProtectedMemberIds);
        Assert.Equal(HttpStatusCode.OK, (await sameBrowser.LoginAsync(anna.Id, key)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await sameBrowser.Client(anna.Id).GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Archived_group_keeps_open_sessions_but_starts_no_ceremony()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await device.RegisterAsync(anna.Id, key)).StatusCode);
        await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(null, true));

        // Sola lettura: la sessione già aperta continua a valere, il nome resta protetto, nessuna scrittura (409).
        Assert.Equal(HttpStatusCode.OK, (await device.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        Assert.Equal(anna.Id, (await device.StateAsync()).VerifiedMemberId);
        Assert.Equal(HttpStatusCode.Forbidden, (await g.Client(anna.Id).GetAsync("/api/me")).StatusCode);
        foreach (var path in new[] { "/api/passkeys/login/options", "/api/passkeys/register/options" })
            Assert.Equal(HttpStatusCode.Conflict, (await g.Client().PostAsJsonAsync(path, new PasskeyMemberRequest(anna.Id))).StatusCode);
    }

    [Fact]
    public async Task Deleting_a_member_or_a_group_removes_its_passkeys()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync("Da cancellare");
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var annaDevice = new Device(g);
        using var annaKey = new SoftwareAuthenticator();
        using var brunoKey = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await annaDevice.RegisterAsync(anna.Id, annaKey)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await new Device(g).RegisterAsync(bruno.Id, brunoKey)).StatusCode);
        await annaDevice.OptionsAsync("login", anna.Id);

        Assert.Equal(HttpStatusCode.NoContent, (await g.Client().DeleteAsync($"/api/members/{bruno.Id}")).StatusCode);
        Assert.Equal(1, await ScalarAsync(app, "SELECT count(*) FROM passkey_credentials"));
        Assert.Equal(1, await ScalarAsync(app, "SELECT count(*) FROM passkey_sessions"));

        var delete = new HttpRequestMessage(HttpMethod.Delete, $"/api/admin/groups/{g.Id}")
        {
            Content = JsonContent.Create(new DeleteGroupRequest("Da cancellare")),
        };
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().SendAsync(delete)).StatusCode);
        foreach (var table in new[] { "passkey_credentials", "passkey_sessions", "passkey_challenges" })
            Assert.Equal(0, await ScalarAsync(app, $"SELECT count(*) FROM {table}"));
    }

    // --- Configurazione, limiti, log -----------------------------------------------------------

    [Fact]
    public async Task Without_configuration_the_feature_is_off()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");

        var stateRes = await g.Client().GetAsync("/api/passkeys");
        var state = (await stateRes.Content.ReadFromJsonAsync<PasskeyStateDto>())!;
        Assert.False(state.Enabled);
        Assert.Empty(state.ProtectedMemberIds);
        // WebAuthn resta vietato dalla Permissions-Policy.
        var policy = string.Join(",", stateRes.Headers.GetValues("Permissions-Policy"));
        Assert.Contains("publickey-credentials-get=()", policy);
        Assert.DoesNotContain("publickey-credentials-create", policy);

        foreach (var path in new[] { "/api/passkeys/register/options", "/api/passkeys/login/options" })
        {
            var res = await g.Client().PostAsJsonAsync(path, new PasskeyMemberRequest(anna.Id));
            Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
            Assert.Contains("Passkeys__RpId", await res.Content.ReadAsStringAsync());
        }
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.Anonymous().GetAsync("/api/passkeys")).StatusCode);
    }

    [Fact]
    public async Task With_configuration_webauthn_is_allowed_only_for_the_app_origin()
    {
        await using var app = NewApp();
        var res = await app.Anonymous().GetAsync("/");
        var policy = string.Join(",", res.Headers.GetValues("Permissions-Policy"));
        Assert.Contains("publickey-credentials-get=(self)", policy);
        Assert.Contains("publickey-credentials-create=(self)", policy);
        Assert.Contains("camera=()", policy);
        Assert.False(res.Headers.Contains("Set-Cookie"));
    }

    [Theory]
    [InlineData("count.example.org", null, true)]
    [InlineData("count.example.org", "https://count.example.org", true)]
    [InlineData("example.org", "https://count.example.org,https://example.org", true)]
    [InlineData("localhost", "http://localhost:8080", true)]
    [InlineData("count.example.org", "http://count.example.org", false)] // solo HTTPS
    [InlineData("count.example.org", "https://altro.example.com", false)] // origine fuori dal dominio
    [InlineData("count.example.org", "https://count.example.org/percorso", false)]
    [InlineData("https://count.example.org", null, false)] // RP ID con lo schema
    [InlineData("count.example.org:8443", null, false)]
    [InlineData("Count.Example.org", null, false)]
    [InlineData("", "https://count.example.org", false)] // origini senza RP ID
    public void Configuration_is_validated_at_startup(string rpId, string? origins, bool valid)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Passkeys:RpId"] = rpId,
            ["Passkeys:Origins"] = origins,
        }).Build();
        if (!valid)
        {
            Assert.Throws<InvalidOperationException>(() => PasskeySettings.Read(config));
            return;
        }
        var settings = PasskeySettings.Read(config);
        Assert.True(settings.Enabled);
        Assert.Equal(rpId, settings.RpId);
        Assert.NotEmpty(settings.Origins);
        Assert.Equal(origins?.StartsWith("http://") == true, settings.AllowsInsecureLocalhost);
    }

    [Fact]
    public void Missing_configuration_means_disabled()
    {
        var settings = PasskeySettings.Read(new ConfigurationBuilder().Build());
        Assert.False(settings.Enabled);
        Assert.Empty(settings.Origins);
    }

    [Fact]
    public async Task On_http_localhost_the_cookie_has_no_host_prefix_and_is_accepted_only_there()
    {
        // Sviluppo e test end-to-end: http://localhost è un contesto sicuro per WebAuthn, ma non per __Host-/Secure.
        await using var app = NewApp(new() { ["Passkeys:Origins"] = "http://localhost:8080" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator { Origin = "http://localhost:8080" };
        Assert.Equal(HttpStatusCode.Created, (await device.RegisterAsync(anna.Id, key)).StatusCode);
        Assert.StartsWith("pandacount-pk-dev-" + g.Id.ToString("N") + "=", device.LastSetCookie);
        Assert.Contains("httponly", device.LastSetCookie!, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", device.LastSetCookie!, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(HttpStatusCode.OK, (await device.Client(anna.Id).GetAsync("/api/me")).StatusCode);

        // Con sole origini HTTPS il cookie senza prefisso non viene nemmeno letto.
        await using var prod = NewApp();
        var pg = await prod.CreateGroupAsync();
        var pAnna = await pg.AddMemberAsync("Anna");
        var pDevice = new Device(pg);
        using var pKey = new SoftwareAuthenticator();
        Assert.Equal(HttpStatusCode.Created, (await pDevice.RegisterAsync(pAnna.Id, pKey)).StatusCode);
        pDevice.Cookie = pDevice.Cookie!.Replace("__Host-pandacount-pk-", "pandacount-pk-dev-");
        Assert.Equal(HttpStatusCode.Forbidden, (await pDevice.Client(pAnna.Id).GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Ceremonies_are_rate_limited()
    {
        await using var app = NewApp(new() { ["Passkeys:RequestsPerMinute"] = "3" });
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var c = g.Client();
        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.OK, (await c.PostAsJsonAsync("/api/passkeys/register/options", new PasskeyMemberRequest(anna.Id))).StatusCode);
        var blocked = await c.PostAsJsonAsync("/api/passkeys/register/options", new PasskeyMemberRequest(anna.Id));
        Assert.Equal(HttpStatusCode.TooManyRequests, blocked.StatusCode);
        Assert.NotNull(blocked.Headers.RetryAfter);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.PostAsync("/api/passkeys/logout", null)).StatusCode);
        // Lo stato (che l'app legge a ogni avvio) e il resto dell'API non sono toccati da questo limite.
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/passkeys")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Credential_data_cookies_and_challenges_never_appear_in_logs()
    {
        await using var app = NewApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var device = new Device(g);
        using var key = new SoftwareAuthenticator();

        var reg = await device.OptionsAsync("register", anna.Id);
        var credential = key.Create(reg.Options);
        device.Capture(await device.Client().PostAsJsonAsync("/api/passkeys/register", new PasskeyRegisterRequest(reg.ChallengeId, credential)));
        var registrationCookie = device.Cookie!.Split('=', 2)[1];
        var login = await device.OptionsAsync("login", anna.Id);
        var assertion = key.Get(login.Options);
        device.Capture(await device.Client().PostAsJsonAsync("/api/passkeys/login", new PasskeyLoginRequest(login.ChallengeId, assertion)));
        key.ReplaceKey();
        Assert.Equal(HttpStatusCode.BadRequest, (await new Device(g).LoginAsync(anna.Id, key)).StatusCode);
        await g.Client(anna.Id).GetAsync("/api/me"); // 403
        await app.Admin().DeleteAsync($"/api/admin/groups/{g.Id}/members/{anna.Id}/passkeys");

        await app.Logs.WaitForAsync(e => e.MessageTemplate.Text.Contains("azzerate"));
        var events = app.Logs.Events;
        var formatter = new RenderedCompactJsonFormatter();
        var sw = new StringWriter();
        foreach (var e in events) formatter.Format(e, sw);
        var json = sw.ToString();

        Assert.Contains(events, e => e.MessageTemplate.Text.StartsWith("Passkey registrata"));
        Assert.Contains(events, e => e.MessageTemplate.Text.StartsWith("Accesso con passkey riuscito"));
        Assert.Contains(events, e => e.Level == Serilog.Events.LogEventLevel.Warning && e.MessageTemplate.Text.Contains("rifiutat"));
        Assert.DoesNotContain(SoftwareAuthenticator.ToBase64Url(key.CredentialId), json);
        Assert.DoesNotContain(Convert.ToHexString(key.CredentialId), json, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(registrationCookie, json);
        Assert.DoesNotContain(device.Cookie!.Split('=', 2)[1], json);
        Assert.DoesNotContain(reg.Options.GetProperty("challenge").GetString()!, json);
        Assert.DoesNotContain(login.Options.GetProperty("challenge").GetString()!, json);
        Assert.DoesNotContain(credential.GetProperty("response").GetProperty("attestationObject").GetString()!, json);
        Assert.DoesNotContain(assertion.GetProperty("response").GetProperty("signature").GetString()!, json);
        Assert.DoesNotContain(g.Token, json);
        Assert.DoesNotContain("Cookie", json);
    }
}
