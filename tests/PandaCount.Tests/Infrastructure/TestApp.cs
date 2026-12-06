using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using PandaCount.Shared;
using Serilog.Core;
using Serilog.Events;

namespace PandaCount.Tests.Infrastructure;

/// <summary>
/// Applicazione di test su un database Postgres vero e nuovo per ogni istanza.
/// La connessione di base arriva da PANDACOUNT_TEST_CONNECTION (in CI il service container);
/// l'utente deve poter creare database.
/// </summary>
public sealed class TestApp : WebApplicationFactory<Program>
{
    public const string AdminToken = "token-admin-di-test-0123456789abcdefghij";
    public const string DefaultConnection = "Host=localhost;Port=5432;Username=postgres;Password=postgres";

    private readonly Dictionary<string, string?> _settings;

    public string DatabaseName { get; } = "pandacount_test_" + Guid.NewGuid().ToString("N")[..12];
    public string ConnectionString { get; }
    public CapturingSink Logs { get; } = new();

    public TestApp(Dictionary<string, string?>? settings = null, string environment = "Testing")
    {
        Environment = environment;
        var baseCs = System.Environment.GetEnvironmentVariable("PANDACOUNT_TEST_CONNECTION") ?? DefaultConnection;
        ConnectionString = new NpgsqlConnectionStringBuilder(baseCs) { Database = DatabaseName }.ConnectionString;
        _settings = new Dictionary<string, string?>
        {
            ["ConnectionStrings:PandaCount"] = ConnectionString,
            ["Admin:Token"] = AdminToken,
            ["OpenApi:Enabled"] = "true",
            ["Access:FailedAttemptsPerMinute"] = "1000",
            ["Access:RequestsPerMinutePerToken"] = "100000",
            ["Access:ImportExportPerMinute"] = "1000",
            ["Serilog:Json"] = "true",
        };
        if (settings is not null)
            foreach (var (k, v) in settings) _settings[k] = v;
    }

    public string Environment { get; }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment(Environment);
        foreach (var (k, v) in _settings) builder.UseSetting(k, v);
        builder.ConfigureTestServices(s =>
        {
            s.AddSingleton<ILogEventSink>(Logs);
            s.AddTransient<IStartupFilter, RemoteIpStartupFilter>();
        });
    }

    /// <summary>
    /// TestServer non ha un IP del client: con l'header <see cref="RemoteIpHeader"/> il test sceglie l'IP
    /// della connessione (prima di qualsiasi middleware dell'app, ForwardedHeaders compreso).
    /// </summary>
    public const string RemoteIpHeader = "X-Test-Remote-Ip";

    private sealed class RemoteIpStartupFilter : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((http, nextMiddleware) =>
            {
                if (http.Request.Headers.TryGetValue(RemoteIpHeader, out var ip))
                {
                    http.Connection.RemoteIpAddress = System.Net.IPAddress.Parse(ip.ToString());
                    http.Request.Headers.Remove(RemoteIpHeader);
                }
                return nextMiddleware(http);
            });
            next(app);
        };
    }

    /// <summary>Client senza autenticazione.</summary>
    public HttpClient Anonymous() => CreateClient();

    public HttpClient Admin()
    {
        var c = CreateClient();
        c.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", AdminToken);
        return c;
    }

    public HttpClient ForToken(string token, Guid? memberId = null)
    {
        var c = CreateClient();
        c.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (memberId is { } id) c.DefaultRequestHeaders.Add(PandaCountHeaders.Member, id.ToString());
        return c;
    }

    /// <summary>Crea un gruppo dall'amministrazione e restituisce un client già autenticato col suo token.</summary>
    public async Task<TestGroup> CreateGroupAsync(string name = "Gruppo di prova")
    {
        var res = await Admin().PostAsJsonAsync("/api/admin/groups", new CreateGroupRequest(name));
        res.EnsureSuccessStatusCode();
        var created = (await res.Content.ReadFromJsonAsync<CreatedGroupDto>())!;
        return new TestGroup(this, created.Group.Id, created.Link.AccessToken);
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (!disposing) return;
        NpgsqlConnection.ClearAllPools();
        var adminCs = new NpgsqlConnectionStringBuilder(ConnectionString) { Database = "postgres" }.ConnectionString;
        using var conn = new NpgsqlConnection(adminCs);
        conn.Open();
        using var cmd = new NpgsqlCommand($"DROP DATABASE IF EXISTS \"{DatabaseName}\" WITH (FORCE)", conn);
        cmd.ExecuteNonQuery();
    }

    public override async ValueTask DisposeAsync()
    {
        await base.DisposeAsync();
        Dispose(true);
    }
}

public sealed record TestGroup(TestApp App, Guid Id, string Token)
{
    public HttpClient Client(Guid? memberId = null) => App.ForToken(Token, memberId);

    public async Task<MemberDto> AddMemberAsync(string name)
    {
        var res = await Client().PostAsJsonAsync("/api/members", new CreateMemberRequest(name));
        res.EnsureSuccessStatusCode();
        return (await res.Content.ReadFromJsonAsync<MemberDto>())!;
    }

    public async Task<EntryDto> AddEntryAsync(EntryRequest req, Guid? actor = null)
    {
        var res = await Client(actor).PostAsJsonAsync("/api/entries", req);
        if (!res.IsSuccessStatusCode)
            throw new InvalidOperationException($"{(int)res.StatusCode}: {await res.Content.ReadAsStringAsync()}");
        return (await res.Content.ReadFromJsonAsync<EntryDto>())!;
    }

    public async Task<BalancesResponse> BalancesAsync() =>
        (await Client().GetFromJsonAsync<BalancesResponse>("/api/balances"))!;
}

/// <summary>Sink Serilog che conserva gli eventi per i controlli sui log.</summary>
public sealed class CapturingSink : ILogEventSink
{
    private readonly ConcurrentQueue<LogEvent> _events = new();

    public IReadOnlyList<LogEvent> Events => _events.ToList();

    /// <summary>
    /// L'evento di fine richiesta viene scritto dopo che il client ha già ricevuto la risposta:
    /// si aspetta (al massimo qualche secondo) che compaia.
    /// </summary>
    public async Task<LogEvent> WaitForAsync(Func<LogEvent, bool> predicate)
    {
        for (var i = 0; i < 100; i++)
        {
            var found = _events.FirstOrDefault(predicate);
            if (found is not null) return found;
            await Task.Delay(50);
        }
        throw new Xunit.Sdk.XunitException("Evento di log atteso non trovato. Eventi:\n" + string.Join("\n", _events.Select(e => e.RenderMessage() + " " + string.Join(",", e.Properties.Select(p => p.Key + "=" + p.Value)))));
    }

    public void Emit(LogEvent logEvent) => _events.Enqueue(logEvent);
}

public static class Requests
{
    public static EntryRequest Expense(Guid paidBy, long total, params Guid[] participants) =>
        new(new DateOnly(2026, 12, 1), EntryType.Expense, "Spesa di prova", paidBy, total, SplitMode.Equal,
            participants.Select(p => new ShareInput(p)).ToList());

    public static EntryRequest Exact(EntryType type, Guid paidBy, long total, params (Guid Member, long Amount)[] shares) =>
        new(new DateOnly(2026, 12, 1), type, "Movimento di prova", paidBy, total, SplitMode.Exact,
            shares.Select(s => new ShareInput(s.Member, s.Amount)).ToList());
}
