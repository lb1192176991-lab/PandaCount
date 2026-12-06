using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>Import: file dei rimborsi, più file insieme, limiti, concorrenza, testo non valido, righe cancellate.</summary>
public class ImportRobustnessTests
{
    private static string Fixture(string name) => Path.Combine(AppContext.BaseDirectory, "Fixtures", name);

    private static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    private static MultipartFormDataContent Files(params (string Name, byte[] Content)[] files)
    {
        var form = new MultipartFormDataContent();
        foreach (var (name, content) in files)
        {
            var part = new ByteArrayContent(content);
            part.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            form.Add(part, "file", name);
        }
        return form;
    }

    private static async Task<MultipartFormDataContent> ExpensesAndReimbursements() => Files(
        ("spese.json", await File.ReadAllBytesAsync(Fixture("sintetico.json"))),
        ("rimborsi.json", await File.ReadAllBytesAsync(Fixture("sintetico-rimborsi.json"))));

    private static string Row(string description = "Riga", string paidBy = "Anna", decimal total = 1m, string? sharesJson = null) =>
        $$"""{"date":"2026-12-01","type":"expense","description":{{JsonSerializer.Serialize(description)}},"paid_by":{{JsonSerializer.Serialize(paidBy)}},"total":{{total.ToString(System.Globalization.CultureInfo.InvariantCulture)}},"shares":{{sharesJson ?? $$"""{{{JsonSerializer.Serialize(paidBy)}}:{{total.ToString(System.Globalization.CultureInfo.InvariantCulture)}}}"""}}}""";

    [Fact]
    public async Task Expenses_and_reimbursements_in_one_multipart_give_hand_computed_balances()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var c = g.Client();

        // Anteprima unica sui due file.
        var preview = await c.PostAsync("/api/import/tricount?dryRun=true", await ExpensesAndReimbursements());
        Assert.Equal(HttpStatusCode.OK, preview.StatusCode);
        var p = (await preview.Content.ReadFromJsonAsync<ImportResultDto>())!;
        Assert.Equal((13, 13, 0), (p.TotalRows, p.EntriesToImport, p.Duplicates));
        Assert.Empty((await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!);

        var res = await c.PostAsync("/api/import/tricount", await ExpensesAndReimbursements());
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var r = (await res.Content.ReadFromJsonAsync<ImportResultDto>())!;
        Assert.True(r.Imported);
        Assert.Equal(13, r.EntriesToImport);

        // I rimborsi sono transfer.
        var transfers = (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries?type=transfer"))!;
        Assert.Equal(4, transfers.TotalCount); // 1 transfer nel file spese + 3 rimborsi
        Assert.Contains(transfers.Items, e => e.Description == "Rimborso pizza" && e.PaidByName == "Bruno" && e.Shares.Single().MemberName == "Anna");

        // Saldi calcolati a mano dai due file di fixture (spese, poi + rimborsi):
        // Anna  -3,50 - 40,00          = -43,50
        // Bruno -28,51 + 40,00         = +11,49
        // Carla -108,17 - 12,34        = -120,51
        // Dario -55,19 + 5,50          = -49,69
        // Elena 195,37 + 12,34 - 5,50  = +202,21
        var balances = (await g.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents);
        Assert.Equal(new Dictionary<string, long>
        {
            ["Anna"] = -4350, ["Bruno"] = 1149, ["Carla"] = -12051, ["Dario"] = -4969, ["Elena"] = 20221,
        }, balances);

        // Rilanciare gli stessi due file: tutto duplicato.
        var again = (await (await c.PostAsync("/api/import/tricount", await ExpensesAndReimbursements())).Content.ReadFromJsonAsync<ImportResultDto>())!;
        Assert.Equal((0, 13), (again.EntriesToImport, again.Duplicates));
    }

    [Fact]
    public async Task Error_in_second_file_imports_nothing_and_names_the_file()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var bad = JsonNode.Parse(await File.ReadAllTextAsync(Fixture("sintetico-rimborsi.json")))!.AsArray();
        bad[1]!["total"] = 99.99;
        var res = await g.Client().PostAsync("/api/import/tricount", Files(
            ("spese.json", await File.ReadAllBytesAsync(Fixture("sintetico.json"))),
            ("rimborsi.json", Encoding.UTF8.GetBytes(bad.ToJsonString()))));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        var r = (await res.Content.ReadFromJsonAsync<ImportResultDto>())!;
        var error = Assert.Single(r.Errors);
        Assert.Equal(("rimborsi.json", 2), (error.File, error.Row));
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
    }

    [Fact]
    public async Task Total_size_of_all_files_is_limited()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        // Due file da 3 MB: ognuno sotto il limite, insieme sopra.
        var half = Encoding.UTF8.GetBytes("[" + new string(' ', 3 * 1024 * 1024) + "]");
        var res = await g.Client().PostAsync("/api/import/tricount", Files(("a.json", half), ("b.json", half)));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, res.StatusCode);
    }

    [Fact]
    public async Task Rows_with_too_many_shares_are_rejected_quickly()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();

        // 201 quote: oltre il limite di 200.
        var shares201 = "{" + string.Join(",", Enumerable.Range(0, 201).Select(i => $"\"M{i}\":{(i == 0 ? 1 : 0)}")) + "}";
        var res = await g.Client().PostAsync("/api/import/tricount", Json($"[{Row(paidBy: "M0", sharesJson: shares201)}]"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        Assert.Contains("200", Assert.Single((await res.Content.ReadFromJsonAsync<ImportResultDto>())!.Errors).Message);

        // Una riga con 300.000 quote (≈4 MB): con un controllo dei duplicati quadratico richiederebbe minuti.
        var huge = new StringBuilder("{");
        for (var i = 0; i < 300_000; i++) huge.Append(i == 0 ? "" : ",").Append("\"n").Append(i).Append("\":0");
        huge.Append('}');
        var sw = Stopwatch.StartNew();
        var big = await g.Client().PostAsync("/api/import/tricount", Json($"[{Row(paidBy: "n0", total: 0, sharesJson: huge.ToString())}]"));
        sw.Stop();
        Assert.Equal(HttpStatusCode.UnprocessableEntity, big.StatusCode);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(10), $"Import lento: {sw.Elapsed}");
    }

    [Fact]
    public async Task Too_many_new_members_are_rejected()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var rows = string.Join(",", Enumerable.Range(0, Limits.MaxNewMembersPerImport + 1).Select(i => Row(paidBy: $"Persona {i}")));
        var res = await g.Client().PostAsync("/api/import/tricount", Json($"[{rows}]"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        Assert.Contains("membri nuovi", Assert.Single((await res.Content.ReadFromJsonAsync<ImportResultDto>())!.Errors).Message);
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);

        // Esattamente il massimo va bene.
        rows = string.Join(",", Enumerable.Range(0, Limits.MaxNewMembersPerImport).Select(i => Row(paidBy: $"Persona {i}")));
        Assert.Equal(HttpStatusCode.OK, (await g.Client().PostAsync("/api/import/tricount", Json($"[{rows}]"))).StatusCode);
    }

    [Fact]
    public async Task Parallel_imports_of_the_same_file_do_not_create_duplicates()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var json = await File.ReadAllTextAsync(Fixture("sintetico.json"));

        var responses = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => g.Client().PostAsync("/api/import/tricount", Json(json))));
        Assert.All(responses, r => Assert.Equal(HttpStatusCode.OK, r.StatusCode));
        var results = await Task.WhenAll(responses.Select(r => r.Content.ReadFromJsonAsync<ImportResultDto>()));
        Assert.Single(results, r => r!.EntriesToImport == 10);
        Assert.Equal(5, results.Count(r => r!.EntriesToImport == 0 && r.Duplicates == 10));

        Assert.Equal(10, (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);
        Assert.Equal(5, (await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!.Count);
    }

    [Theory]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena\u0000","paid_by":"Anna","total":1,"shares":{"Anna":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena \ud800","paid_by":"Anna","total":1,"shares":{"Anna":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","paid_by":"An\u0000na","total":1,"shares":{"An\u0000na":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","paid_by":"Anna","total":1,"shares":{"\udc00":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","category":"\ud800","paid_by":"Anna","total":1,"shares":{"Anna":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"   ","paid_by":"Anna","total":1,"shares":{"Anna":1}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","paid_by":"Anna","total":1000000000.01,"shares":{"Anna":1000000000.01}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","paid_by":"Anna","total":1e27,"shares":{"Anna":1e27}}""")]
    [InlineData("""{"date":"2026-12-01","type":"expense","description":"Cena","paid_by":"Anna","total":0,"shares":{"Anna":9e18,"Bruno":9e18}}""")]
    public async Task Invalid_text_and_amounts_in_import_return_422(string row)
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var res = await g.Client().PostAsync("/api/import/tricount", Json($"[{row}]"));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, res.StatusCode);
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
    }

    [Fact]
    public async Task Import_trims_text_like_the_api()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var row = """{"date":"2026-12-01","type":"expense","description":"  Cena  ","category":"  CIBO ","paid_by":" Anna ","total":2,"shares":{" Anna":1,"Bruno ":1}}""";
        Assert.Equal(HttpStatusCode.OK, (await g.Client().PostAsync("/api/import/tricount", Json($"[{row}]"))).StatusCode);
        var e = (await g.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items.Single();
        Assert.Equal(("Cena", "CIBO", "Anna"), (e.Description, e.Category, e.PaidByName));
        // Rilanciato: è un duplicato (stessa chiave dopo la normalizzazione).
        var again = (await (await g.Client().PostAsync("/api/import/tricount", Json($"[{row}]"))).Content.ReadFromJsonAsync<ImportResultDto>())!;
        Assert.Equal(1, again.Duplicates);
    }

    [Fact]
    public async Task Export_with_deleted_marks_them_and_import_skips_them()
    {
        await using var app = new TestApp();
        var source = await app.CreateGroupAsync("Origine");
        var anna = await source.AddMemberAsync("Anna");
        var bruno = await source.AddMemberAsync("Bruno");
        await source.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id));
        var gone = await source.AddEntryAsync(Requests.Expense(bruno.Id, 5000, anna.Id, bruno.Id) with { Description = "Cancellato" });
        await source.Client().DeleteAsync($"/api/entries/{gone.Id}");
        await source.AddEntryAsync(Requests.Exact(EntryType.Transfer, bruno.Id, 500, (anna.Id, 500)));

        var json = await source.Client().GetStringAsync("/api/export/entries.json?includeDeleted=true");
        var rows = JsonNode.Parse(json)!.AsArray();
        Assert.Equal(3, rows.Count);
        var deleted = Assert.Single(rows, r => r!["deleted"]?.GetValue<bool>() == true);
        Assert.Equal("Cancellato", deleted!["description"]!.GetValue<string>());
        Assert.Equal(2, rows.Count(r => r!["deleted"] is null)); // il campo compare solo quando è true
        // I transfer escono come "reimbursement", come nel file rimborsi di Tricount.
        Assert.Single(rows, r => r!["type"]!.GetValue<string>() == "reimbursement");

        var target = await app.CreateGroupAsync("Destinazione");
        var res = await target.Client().PostAsync("/api/import/tricount", Json(json));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var r = (await res.Content.ReadFromJsonAsync<ImportResultDto>())!;
        Assert.Equal((3, 2, 1), (r.TotalRows, r.EntriesToImport, r.SkippedDeleted));
        var types = (await target.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items.Select(e => e.Type).Order();
        Assert.Equal([EntryType.Expense, EntryType.Transfer], types);
        Assert.Equal(
            (await source.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents),
            (await target.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents));
    }
}
