using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

public class ImportExportTests
{
    private static readonly string FixturePath = Path.Combine(AppContext.BaseDirectory, "Fixtures", "sintetico.json");

    private static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    /// <summary>Saldi attesi calcolati in modo indipendente dal file, con decimal.</summary>
    private static Dictionary<string, long> ExpectedBalances(string json)
    {
        var result = new Dictionary<string, long>();
        foreach (var row in JsonDocument.Parse(json).RootElement.EnumerateArray())
        {
            var sign = row.GetProperty("type").GetString() == "income" ? -1 : 1;
            var payer = row.GetProperty("paid_by").GetString()!;
            result[payer] = result.GetValueOrDefault(payer) + sign * (long)(row.GetProperty("total").GetDecimal() * 100m);
            foreach (var s in row.GetProperty("shares").EnumerateObject())
                result[s.Name] = result.GetValueOrDefault(s.Name) - sign * (long)(s.Value.GetDecimal() * 100m);
        }
        return result;
    }

    [Fact]
    public async Task Dry_run_import_then_duplicates_on_second_run()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var json = await File.ReadAllTextAsync(FixturePath);
        var c = g.Client();

        var preview = await (await c.PostAsync("/api/import/tricount?dryRun=true", Json(json))).Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.True(preview!.DryRun);
        Assert.False(preview.Imported);
        Assert.Equal(10, preview.TotalRows);
        Assert.Equal(10, preview.EntriesToImport);
        Assert.Equal(["Anna", "Bruno", "Carla", "Dario", "Elena"], preview.NewMembers);
        Assert.Empty((await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!);

        var first = await c.PostAsync("/api/import/tricount", Json(json));
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var r1 = await first.Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.True(r1!.Imported);
        Assert.Equal(10, r1.EntriesToImport);
        Assert.Equal(0, r1.Duplicates);

        var r2 = await (await c.PostAsync("/api/import/tricount", Json(json))).Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.Equal(0, r2!.EntriesToImport);
        Assert.Equal(10, r2.Duplicates);
        Assert.Empty(r2.NewMembers);
        Assert.Equal(10, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);

        // Saldi uguali a quelli calcolati dal file; somma zero.
        var balances = (await g.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents);
        Assert.Equal(ExpectedBalances(json), balances);
        Assert.Equal(0, balances.Values.Sum());

        // Emoji e caratteri non ASCII conservati.
        var entries = await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?q=concerto");
        Assert.Equal("Biglietti concerto 🎸🤘", entries!.Items.Single().Description);
        Assert.Single((await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?q=«speciale»"))!.Items);

        // Storico: un evento riassuntivo + uno per movimento.
        var imported = await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=imported&pageSize=500");
        // 10 movimenti + un riepilogo per ciascuno dei due import (anche quello fatto solo di duplicati).
        Assert.Equal(12, imported!.TotalCount);
        Assert.Equal(2, imported.Items.Count(a => a.EntityType == AuditEntityType.Import));
    }

    [Fact]
    public async Task Multipart_import_works()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        using var form = new MultipartFormDataContent();
        var file = new ByteArrayContent(await File.ReadAllBytesAsync(FixturePath));
        file.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        form.Add(file, "file", "export.json");
        var res = await g.Client().PostAsync("/api/import/tricount", form);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal(10, (await res.Content.ReadFromJsonAsync<ImportResultDto>())!.EntriesToImport);
    }

    [Fact]
    public async Task One_bad_row_imports_nothing_and_lists_errors()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var rows = JsonNode.Parse(await File.ReadAllTextAsync(FixturePath))!.AsArray();
        rows[2]!["total"] = 35.31;          // quote 35,32 ≠ totale
        rows[4]!["date"] = "2026-13-45";   // data non valida
        rows[6]!["type"] = "boh";          // tipo sconosciuto
        var res = await g.Client().PostAsync("/api/import/tricount", Json(rows.ToJsonString()));

        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        var result = await res.Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.False(result!.Imported);
        Assert.Equal([3, 5, 7], result.Errors.Select(e => e.Row).Distinct());
        Assert.Contains(result.Errors, e => e.Message.Contains("diversa dal totale"));
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
        Assert.Equal(0, (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
    }

    [Fact]
    public async Task Garbage_and_oversized_imports_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var c = g.Client();
        Assert.Equal(HttpStatusCode.UnprocessableEntity, (await c.PostAsync("/api/import/tricount", Json("{non json"))).StatusCode);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, (await c.PostAsync("/api/import/tricount", Json("{\"a\":1}"))).StatusCode);
        Assert.Equal(HttpStatusCode.UnsupportedMediaType,
            (await c.PostAsync("/api/import/tricount", new StringContent("x", Encoding.UTF8, "text/plain"))).StatusCode);
        var tooBig = Json("[" + new string(' ', 6 * 1024 * 1024) + "]");
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await c.PostAsync("/api/import/tricount", tooBig)).StatusCode);
    }

    [Fact]
    public async Task Export_json_reimported_in_empty_group_gives_same_balances()
    {
        await using var app = new TestApp();
        var source = await app.CreateGroupAsync("Origine");
        await source.Client().PostAsync("/api/import/tricount", Json(await File.ReadAllTextAsync(FixturePath)));
        // Un movimento creato a mano con divisione uguale e resto, poi uno cancellato (escluso dall'export).
        var members = await source.Client().GetFromJsonAsync<List<MemberDto>>("/api/members");
        var ids = members!.Select(m => m.Id).ToArray();
        await source.AddEntryAsync(Requests.Expense(ids[0], 1001, ids));
        var deleted = await source.AddEntryAsync(Requests.Expense(ids[1], 5000, ids));
        await source.Client().DeleteAsync($"/api/entries/{deleted.Id}");

        var exportRes = await source.Client().GetAsync("/api/export/entries.json");
        Assert.Equal("application/json", exportRes.Content.Headers.ContentType?.MediaType);
        var exported = await exportRes.Content.ReadAsStringAsync();
        Assert.Contains(JsonDocument.Parse(exported).RootElement.EnumerateArray(),
            e => e.GetProperty("description").GetString() == "Biglietti concerto 🎸🤘");
        Assert.Equal(11, JsonDocument.Parse(exported).RootElement.GetArrayLength());

        var target = await app.CreateGroupAsync("Destinazione");
        var r = await target.Client().PostAsync("/api/import/tricount", Json(exported));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);

        var a = (await source.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents);
        var b = (await target.BalancesAsync()).Balances.ToDictionary(x => x.MemberName, x => x.BalanceCents);
        Assert.Equal(a, b);

        // includeDeleted=true include anche il movimento cancellato.
        var all = await source.Client().GetStringAsync("/api/export/entries.json?includeDeleted=true");
        Assert.Equal(12, JsonDocument.Parse(all).RootElement.GetArrayLength());
    }

    [Fact]
    public async Task Csv_export_is_excel_friendly_and_neutralizes_formulas()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var a = await g.AddMemberAsync("Anna");
        var b = await g.AddMemberAsync("=HYPERLINK(\"http://x\")");
        await g.AddEntryAsync(Requests.Expense(a.Id, 1050, a.Id, b.Id) with { Description = "=1+1;rischio" });
        await g.AddEntryAsync(Requests.Expense(a.Id, 200, a.Id) with { Description = "@SUM(A1)" });

        var res = await g.Client().GetAsync("/api/export/entries.csv");
        Assert.Equal("text/csv", res.Content.Headers.ContentType?.MediaType);
        var bytes = await res.Content.ReadAsByteArrayAsync();
        Assert.Equal(new byte[] { 0xEF, 0xBB, 0xBF }, bytes[..3]);
        var text = Encoding.UTF8.GetString(bytes[3..]);
        var lines = text.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        Assert.StartsWith("Data;Tipo;Descrizione;Categoria;Pagato da;Totale;", lines[0]);
        Assert.Contains("\"'=HYPERLINK(\"\"http://x\"\")\"", lines[0]);
        Assert.Contains("\"'=1+1;rischio\"", text);
        Assert.Contains(";'@SUM(A1);", text);
        Assert.Contains(";10,50;", text);
        Assert.DoesNotContain(";=", text);
        Assert.DoesNotContain(";@", text);

        var audit = await g.Client().GetAsync("/api/export/audit.csv");
        var auditText = Encoding.UTF8.GetString((await audit.Content.ReadAsByteArrayAsync())[3..]);
        Assert.StartsWith("Data e ora;Attore;Azione;Tipo;Id;Prima;Dopo", auditText);
        var auditJson = await g.Client().GetFromJsonAsync<List<AuditEventDto>>("/api/export/audit.json");
        Assert.Equal(5, auditJson!.Count); // gruppo creato, 2 membri, 2 movimenti
    }
}
