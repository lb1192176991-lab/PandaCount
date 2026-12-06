using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

public class AccessTests
{
    [Fact]
    public async Task Healthz_is_open_and_checks_database()
    {
        await using var app = new TestApp();
        var res = await app.Anonymous().GetAsync("/healthz");
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("ok", await res.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Healthz_returns_503_when_database_is_unreachable()
    {
        await using var app = new TestApp();
        var res0 = await app.Anonymous().GetAsync("/healthz"); // avvio con il database vero (migrazioni)
        Assert.Equal(HttpStatusCode.OK, res0.StatusCode);

        // Stessa app, ma il database viene eliminato: /healthz deve rispondere 503.
        Npgsql.NpgsqlConnection.ClearAllPools();
        var adminCs = new Npgsql.NpgsqlConnectionStringBuilder(app.ConnectionString) { Database = "postgres" }.ConnectionString;
        await using (var conn = new Npgsql.NpgsqlConnection(adminCs))
        {
            await conn.OpenAsync();
            await using var cmd = new Npgsql.NpgsqlCommand($"DROP DATABASE \"{app.DatabaseName}\" WITH (FORCE)", conn);
            await cmd.ExecuteNonQueryAsync();
        }
        var res = await app.Anonymous().GetAsync("/healthz");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
    }

    [Fact]
    public async Task Api_without_token_returns_401_problem()
    {
        await using var app = new TestApp();
        await app.CreateGroupAsync();
        var res = await app.Anonymous().GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        Assert.Equal("application/problem+json", res.Content.Headers.ContentType?.MediaType);
    }

    [Theory]
    [InlineData("sbagliato")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] // forma giusta, token inesistente
    public async Task Api_with_wrong_token_returns_401(string token)
    {
        await using var app = new TestApp();
        await app.CreateGroupAsync();
        var res = await app.ForToken(token).GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Admin_token_is_not_a_group_token_and_vice_versa()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.Admin().GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync("/api/admin/groups")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.ForToken("x").GetAsync("/api/admin/groups")).StatusCode);
    }

    [Fact]
    public async Task Failed_attempts_are_limited_but_valid_tokens_always_pass()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "3" });
        var g = await app.CreateGroupAsync();
        var bad = app.ForToken("sbagliato");
        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.Unauthorized, (await bad.GetAsync("/api/me")).StatusCode);

        // Oltre il limite i tentativi sbagliati ricevono 429 con Retry-After...
        var blocked = await bad.GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.TooManyRequests, blocked.StatusCode);
        Assert.NotNull(blocked.Headers.RetryAfter);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await app.ForToken("altro-token-sbagliato").GetAsync("/api/admin/groups")).StatusCode);

        // ...ma dallo stesso IP un token valido (gruppo o admin) passa sempre e non consuma il limite.
        for (var i = 0; i < 5; i++)
            Assert.Equal(HttpStatusCode.OK, (await g.Client().GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await app.Admin().GetAsync("/api/admin/groups")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await bad.GetAsync("/api/me")).StatusCode);
    }

    private static HttpRequestMessage Me(string token, string remoteIp, string? forwardedFor = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/api/me");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        req.Headers.Add(TestApp.RemoteIpHeader, remoteIp);
        if (forwardedFor is not null) req.Headers.Add("X-Forwarded-For", forwardedFor);
        return req;
    }

    [Fact]
    public async Task Failed_attempts_from_ipv6_are_counted_per_64_prefix()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "2" });
        var c = app.Anonymous();
        // Indirizzi diversi nella stessa /64 condividono il limite.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "2001:db8:1:2::1"))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "2001:db8:1:2::abcd"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.SendAsync(Me("x", "2001:db8:1:2:ffff:ffff:ffff:ffff"))).StatusCode);
        // Un'altra /64 ha il suo limite.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "2001:db8:1:3::1"))).StatusCode);
    }

    [Fact]
    public void Partition_key_uses_ipv4_address_and_ipv6_64_prefix()
    {
        Assert.Equal("192.0.2.7", PandaCount.Api.Infrastructure.FailedAccessLimiter.PartitionKey(IPAddress.Parse("192.0.2.7")));
        Assert.Equal("192.0.2.7", PandaCount.Api.Infrastructure.FailedAccessLimiter.PartitionKey(IPAddress.Parse("::ffff:192.0.2.7")));
        Assert.Equal("2001:db8:1:2::/64", PandaCount.Api.Infrastructure.FailedAccessLimiter.PartitionKey(IPAddress.Parse("2001:db8:1:2:3:4:5:6")));
    }

    [Fact]
    public async Task Spoofed_forwarded_for_from_undeclared_network_is_ignored()
    {
        await using var app = new TestApp(new()
        {
            ["Access:FailedAttemptsPerMinute"] = "2",
            ["Proxy:KnownNetworks"] = "10.0.0.0/8",
        });
        var c = app.Anonymous();
        // Il client 192.0.2.10 non è un proxy dichiarato: cambiare X-Forwarded-For a ogni tentativo non serve.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "192.0.2.10", "198.51.100.1"))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "192.0.2.10", "198.51.100.2"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.SendAsync(Me("x", "192.0.2.10", "198.51.100.3"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.SendAsync(Me("x", "192.0.2.10"))).StatusCode);
    }

    [Fact]
    public async Task Forwarded_for_from_declared_proxy_network_is_used()
    {
        await using var app = new TestApp(new()
        {
            ["Access:FailedAttemptsPerMinute"] = "2",
            ["Proxy:KnownNetworks"] = "192.168.1.1/32, 10.0.0.0/8",
        });
        var c = app.Anonymous();
        // Il proxy 10.1.2.3 è in una rete dichiarata: conta l'IP del client in X-Forwarded-For.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "10.1.2.3", "203.0.113.1"))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "192.168.1.1", "203.0.113.1"))).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.SendAsync(Me("x", "10.1.2.3", "203.0.113.1"))).StatusCode);
        // Un altro client dietro lo stesso proxy non è bloccato.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(Me("x", "10.1.2.3", "203.0.113.2"))).StatusCode);
    }

    [Fact]
    public async Task Startup_warns_when_proxy_networks_are_missing_outside_development()
    {
        await using (var app = new TestApp())
        {
            await app.CreateGroupAsync();
            Assert.Contains(app.Logs.Events, e => e.Level == Serilog.Events.LogEventLevel.Warning
                                                 && e.RenderMessage().Contains("Proxy__KnownNetworks è vuoto"));
        }
        await using (var app = new TestApp(new() { ["Proxy:KnownNetworks"] = "172.18.0.0/16" }))
        {
            await app.CreateGroupAsync();
            Assert.DoesNotContain(app.Logs.Events, e => e.RenderMessage().Contains("Proxy__KnownNetworks"));
        }
    }

    [Fact]
    public async Task General_per_token_limit_returns_429_only_for_that_token()
    {
        await using var app = new TestApp(new() { ["Access:RequestsPerMinutePerToken"] = "5" });
        var a = await app.CreateGroupAsync("A");
        var b = await app.CreateGroupAsync("B");
        for (var i = 0; i < 5; i++)
            Assert.Equal(HttpStatusCode.OK, (await a.Client().GetAsync("/api/me")).StatusCode);
        var limited = await a.Client().GetAsync("/api/members");
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.NotNull(limited.Headers.RetryAfter);
        Assert.Equal("no-store", limited.Headers.CacheControl?.ToString());
        Assert.Equal(HttpStatusCode.OK, (await b.Client().GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Import_export_rate_limit_returns_429()
    {
        await using var app = new TestApp(new() { ["Access:ImportExportPerMinute"] = "2" });
        var g = await app.CreateGroupAsync();
        var c = g.Client();
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/export/entries.json")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/export/entries.csv")).StatusCode);
        var res = await c.GetAsync("/api/export/audit.json");
        Assert.Equal(HttpStatusCode.TooManyRequests, res.StatusCode);
        Assert.NotNull(res.Headers.RetryAfter);
        // Gli altri endpoint non sono toccati dal limite dedicato.
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Me_returns_group_and_selected_member()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Vacanze");
        var anna = await g.AddMemberAsync("Anna");

        var anon = await g.Client().GetFromJsonAsync<MeDto>("/api/me");
        Assert.Equal("Vacanze", anon!.Group.Name);
        Assert.Null(anon.Member);

        var me = await g.Client(anna.Id).GetFromJsonAsync<MeDto>("/api/me");
        Assert.Equal(anna.Id, me!.Member!.Id);
    }

    [Fact]
    public async Task Unknown_member_header_returns_400()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var res = await g.Client(Guid.NewGuid()).GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        var c = g.Client();
        c.DefaultRequestHeaders.Add(PandaCountHeaders.Member, "non-un-guid");
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync("/api/me")).StatusCode);
    }

    [Fact]
    public async Task Security_headers_are_on_every_response()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var responses = new[]
        {
            await app.Anonymous().GetAsync("/healthz"),
            await app.Anonymous().GetAsync("/"),
            await app.Anonymous().GetAsync("/g"),
            await app.Anonymous().GetAsync("/api/me"),
            await g.Client().GetAsync("/api/me"),
            await g.Client().GetAsync("/api/inesistente"),
        };
        foreach (var res in responses)
        {
            string H(string name) => res.Headers.TryGetValues(name, out var v) ? string.Join(",", v) : "";
            var csp = H("Content-Security-Policy");
            Assert.Contains("default-src 'none'", csp);
            Assert.Contains("frame-ancestors 'none'", csp);
            Assert.Contains("require-trusted-types-for 'script'", csp);
            // Solo le policy Trusted Types di Angular e quella per registrare il service worker, che restituisce
            // un URL costante (niente 'angular#unsafe-bypass', niente 'default', niente policy arbitrarie).
            Assert.EndsWith("; trusted-types angular angular#bundler pandacount#sw", csp);
            Assert.DoesNotContain("unsafe-bypass", csp);
            Assert.DoesNotContain("unsafe-inline", csp);
            Assert.DoesNotContain("unsafe-eval", csp);
            Assert.Equal("no-referrer", H("Referrer-Policy"));
            Assert.Equal("nosniff", H("X-Content-Type-Options"));
            Assert.StartsWith("max-age=", H("Strict-Transport-Security"));
            Assert.Contains("camera=()", H("Permissions-Policy"));
            Assert.Equal("same-origin", H("Cross-Origin-Opener-Policy"));
            Assert.Equal("same-origin", H("Cross-Origin-Resource-Policy"));
            Assert.Contains("noindex", H("X-Robots-Tag"));
            Assert.False(res.Headers.Contains("Server"));
            Assert.False(res.Headers.Contains("Set-Cookie"));
            Assert.False(res.Headers.Contains("Access-Control-Allow-Origin"));
        }
        Assert.Equal("no-store", responses[4].Headers.CacheControl?.ToString());
    }

    [Fact]
    public async Task Spa_fallback_serves_index_but_not_for_api_or_openapi()
    {
        await using var app = new TestApp();
        var c = app.Anonymous();
        var g = await c.GetAsync("/g");
        Assert.Equal(HttpStatusCode.OK, g.StatusCode);
        Assert.Equal("text/html", g.Content.Headers.ContentType?.MediaType);
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/movimenti/123")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await c.GetAsync("/openapi/altro")).StatusCode);
        var group = await app.CreateGroupAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await group.Client().GetAsync("/api/non-esiste")).StatusCode);
    }

    [Fact]
    public async Task Openapi_is_not_exposed_in_production()
    {
        await using var app = new TestApp(new() { ["OpenApi:Enabled"] = null }, environment: "Production");
        var res = await app.Anonymous().GetAsync("/openapi/v1.json");
        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
    }

    [Fact]
    public async Task Startup_fails_without_admin_token_outside_development()
    {
        await using var app = new TestApp(new() { ["Admin:Token"] = null }, environment: "Production");
        var ex = Assert.ThrowsAny<Exception>(() => app.CreateClient());
        Assert.Contains("Admin__Token", ex.ToString());
    }

    [Fact]
    public async Task Short_admin_token_is_rejected_at_startup()
    {
        await using var app = new TestApp(new() { ["Admin:Token"] = "corto" });
        var ex = Assert.ThrowsAny<Exception>(() => app.CreateClient());
        Assert.Contains("almeno 32", ex.ToString());
    }

    [Fact]
    public async Task Large_bodies_are_rejected_with_413_and_no_store()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var big = new string('a', 2 * 1024 * 1024);
        var body = $"{{\"name\":\"{big}\"}}";

        var res = await g.Client().PostAsync("/api/members", new StringContent(body, new MediaTypeHeaderValue("application/json")));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, res.StatusCode);
        Assert.Equal("no-store", res.Headers.CacheControl?.ToString());

        // Il limite sul corpo risponde prima del controllo del token: anche qui no-store.
        var anon = await app.Anonymous().PostAsync("/api/members", new StringContent(body, new MediaTypeHeaderValue("application/json")));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, anon.StatusCode);
        Assert.Equal("no-store", anon.Headers.CacheControl?.ToString());
    }
}
