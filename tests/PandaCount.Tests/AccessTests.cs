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
    public async Task Too_many_failed_attempts_return_429_with_retry_after()
    {
        await using var app = new TestApp(new() { ["Access:FailedAttemptsPerMinute"] = "3" });
        var g = await app.CreateGroupAsync();
        var bad = app.ForToken("sbagliato");
        for (var i = 0; i < 3; i++)
            Assert.Equal(HttpStatusCode.Unauthorized, (await bad.GetAsync("/api/me")).StatusCode);
        var blocked = await bad.GetAsync("/api/me");
        Assert.Equal(HttpStatusCode.TooManyRequests, blocked.StatusCode);
        Assert.True(blocked.Headers.RetryAfter is not null);
        // Anche gli altri tentativi dallo stesso IP restano bloccati per la finestra.
        Assert.Equal(HttpStatusCode.TooManyRequests, (await g.Client().GetAsync("/api/me")).StatusCode);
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
    public async Task Large_bodies_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var big = new string('a', 2 * 1024 * 1024);
        var res = await g.Client().PostAsync("/api/members",
            new StringContent($"{{\"name\":\"{big}\"}}", new MediaTypeHeaderValue("application/json")));
        Assert.True(res.StatusCode is HttpStatusCode.RequestEntityTooLarge or HttpStatusCode.BadRequest, res.StatusCode.ToString());
    }
}
