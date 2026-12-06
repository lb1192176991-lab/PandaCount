using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;
using Serilog.Events;
using Serilog.Formatting.Compact;

namespace PandaCount.Tests;

public class LoggingTests
{
    private static string RenderJson(IEnumerable<LogEvent> events)
    {
        var formatter = new RenderedCompactJsonFormatter();
        var sw = new StringWriter();
        foreach (var e in events) formatter.Format(e, sw);
        return sw.ToString();
    }

    [Fact]
    public async Task Tokens_never_appear_in_logs()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        await g.Client(anna.Id).GetAsync("/api/me");
        await g.Client().GetAsync("/api/export/entries.json");
        await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null);
        await g.Client().GetAsync("/api/me");                 // token ormai revocato: Warning
        await app.Anonymous().GetAsync("/g/" + g.Token);     // vecchia forma con il token nel percorso
        await app.ForToken("token-sbagliato-" + g.Token).GetAsync("/api/me");
        await app.Anonymous().GetAsync("/healthz");
        await app.Anonymous().GetAsync("/fine");

        // Il percorso con il token è mascherato.
        await app.Logs.WaitForAsync(e => e.Properties.TryGetValue("ClientPath", out var p) && p.ToString().Contains("/g/***"));
        await app.Logs.WaitForAsync(e => e.Properties.TryGetValue("ClientPath", out var p) && p.ToString().Contains("/fine"));

        var events = app.Logs.Events;
        var json = RenderJson(events);
        Assert.NotEmpty(events);
        Assert.DoesNotContain(g.Token, json);
        Assert.DoesNotContain(TestApp.AdminToken, json);
        Assert.DoesNotContain("Bearer", json);
        Assert.DoesNotContain("Authorization", json);

        // /healthz non finisce nel log delle richieste.
        Assert.DoesNotContain(events, e => e.Properties.TryGetValue("RequestPath", out var p) && p.ToString().Contains("healthz"));
        // Warning per i tentativi con token sbagliato.
        Assert.Contains(events, e => e.Level == LogEventLevel.Warning && e.MessageTemplate.Text.Contains("negato"));
        // Information per export e rotazione.
        Assert.Contains(events, e => e.Level == LogEventLevel.Information && e.MessageTemplate.Text.StartsWith("Export"));
        Assert.Contains(events, e => e.Level == LogEventLevel.Information && e.MessageTemplate.Text.Contains("rigenerato"));
    }

    [Fact]
    public async Task First_start_on_empty_database_logs_no_errors()
    {
        // Database vuoto già creato, come con il container postgres e POSTGRES_DB.
        await using var app = new TestApp();
        {
            var adminCs = new Npgsql.NpgsqlConnectionStringBuilder(app.ConnectionString) { Database = "postgres" }.ConnectionString;
            await using var conn = new Npgsql.NpgsqlConnection(adminCs);
            await conn.OpenAsync();
            await using var cmd = new Npgsql.NpgsqlCommand($"CREATE DATABASE \"{app.DatabaseName}\"", conn);
            await cmd.ExecuteNonQueryAsync();
        }
        Assert.Equal(HttpStatusCode.OK, (await app.Anonymous().GetAsync("/healthz")).StatusCode);
        var errors = app.Logs.Events.Where(e => e.Level >= LogEventLevel.Error).ToList();
        Assert.True(errors.Count == 0, string.Join("\n", errors.Select(e => e.Properties.GetValueOrDefault("SourceContext") + ": " + e.RenderMessage())));
    }

    [Theory]
    [InlineData("//g/SEGRETOXYZ")]
    [InlineData("/g%2FSEGRETOXYZ")]
    [InlineData("/g%2fSEGRETOXYZ")]
    [InlineData("/G/SEGRETOXYZ")]
    [InlineData("///g//SEGRETOXYZ")]
    [InlineData("/g%252FSEGRETOXYZ")]
    public async Task Token_in_path_is_masked_in_every_log_property(string path)
    {
        // Con i log di hosting di ASP.NET Core a Information compaiono anche "Request starting" (proprietà Path)
        // e lo scope di hosting (RequestPath), creati prima di qualsiasi middleware.
        await using var app = new TestApp(new() { ["Serilog:MinimumLevel:Override:Microsoft.AspNetCore"] = "Information" });
        var res = await app.Anonymous().GetAsync(new Uri("http://localhost" + path)); // assoluto: "//g/..." sarebbe un host
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        await app.Logs.WaitForAsync(e => e.Properties.TryGetValue("ClientPath", out var p) && p.ToString().Contains("/g/***"));
        await app.Logs.WaitForAsync(e => e.MessageTemplate.Text.StartsWith("Request finished"));

        var events = app.Logs.Events;
        Assert.Contains(events, e => e.Properties.ContainsKey("RequestPath") && e.MessageTemplate.Text.StartsWith("Request starting"));
        var json = RenderJson(events);
        Assert.DoesNotContain("SEGRETOXYZ", json);
        Assert.DoesNotContain("SEGRETOXYZ", string.Join("\n", events.Select(e => e.RenderMessage())));
    }

    [Fact]
    public async Task Request_events_have_trace_id_route_member_and_compact_json()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        await g.Client(anna.Id).GetAsync($"/api/members/{anna.Id}");

        var request = await app.Logs.WaitForAsync(e => e.Properties.ContainsKey("RequestRoute")
                                                      && e.Properties["RequestRoute"].ToString().Contains("{id:guid}"));
        Assert.NotNull(request.TraceId);
        Assert.NotNull(request.SpanId);
        Assert.Equal("\"Anna\"", request.Properties["Member"].ToString());
        Assert.Equal("200", request.Properties["StatusCode"].ToString());

        var line = RenderJson([request]).Trim();
        Assert.DoesNotContain('\n', line);
        using var doc = JsonDocument.Parse(line);
        Assert.True(doc.RootElement.TryGetProperty("@tr", out _));
        Assert.True(doc.RootElement.TryGetProperty("@sp", out _));
        Assert.True(doc.RootElement.TryGetProperty("Elapsed", out _));
        Assert.Equal("GET", doc.RootElement.GetProperty("RequestMethod").GetString());
    }
}

public partial class OpenApiContractTests
{
    /// <summary>
    /// Il documento OpenAPI è il contratto del frontend: docs/openapi.json deve essere aggiornato.
    /// Per rigenerarlo: UPDATE_OPENAPI=1 dotnet test --filter OpenApiContractTests
    /// </summary>
    [Fact]
    public async Task Committed_openapi_document_is_up_to_date()
    {
        await using var app = new TestApp();
        var actual = (await app.Anonymous().GetStringAsync("/openapi/v1.json")).Replace("\r\n", "\n").TrimEnd() + "\n";
        var path = Path.Combine(FindRepoRoot(), "docs", "openapi.json");

        if (Environment.GetEnvironmentVariable("UPDATE_OPENAPI") == "1")
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllTextAsync(path, actual, new UTF8Encoding(false));
        }

        Assert.True(File.Exists(path), "Manca docs/openapi.json: lancia i test con UPDATE_OPENAPI=1.");
        var committed = (await File.ReadAllTextAsync(path)).Replace("\r\n", "\n");
        Assert.True(committed == actual, "docs/openapi.json non è aggiornato: lancia i test con UPDATE_OPENAPI=1 e committa il file.");
    }

    [Fact]
    public async Task Openapi_document_is_complete()
    {
        await using var app = new TestApp();
        using var doc = JsonDocument.Parse(await app.Anonymous().GetStringAsync("/openapi/v1.json"));
        var root = doc.RootElement;
        var operationIds = new List<string>();
        foreach (var path in root.GetProperty("paths").EnumerateObject())
        {
            foreach (var op in path.Value.EnumerateObject().Where(o => o.Name is "get" or "post" or "put" or "delete"))
            {
                Assert.True(op.Value.TryGetProperty("operationId", out var id), $"{op.Name} {path.Name} senza operationId");
                operationIds.Add(id.GetString()!);
                var responses = op.Value.GetProperty("responses");
                Assert.True(responses.EnumerateObject().Any(r => r.Name.StartsWith('2')), $"{path.Name} senza risposta 2xx");
                if (path.Name.StartsWith("/api/"))
                    Assert.True(responses.TryGetProperty("401", out _), $"{op.Name} {path.Name} senza 401");
            }
        }
        Assert.Equal(operationIds.Count, operationIds.Distinct().Count());
        Assert.Contains("ListEntries", operationIds);
        Assert.Contains("AdminCreateGroup", operationIds);

        var schemas = root.GetProperty("components").GetProperty("schemas");
        var entryType = schemas.GetProperty("EntryType");
        Assert.Equal(["expense", "transfer", "income"], entryType.GetProperty("enum").EnumerateArray().Select(e => e.GetString()));
        var entryDto = schemas.GetProperty("EntryDto");
        Assert.Contains("totalCents", entryDto.GetProperty("required").EnumerateArray().Select(e => e.GetString()));
        Assert.True(root.GetProperty("components").GetProperty("securitySchemes").TryGetProperty("LinkToken", out _));
    }
}

public partial class OpenApiContractTests
{
    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "PandaCount.sln"))) dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("PandaCount.sln non trovato.");
    }
}
