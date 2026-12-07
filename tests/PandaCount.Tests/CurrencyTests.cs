using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

/// <summary>
/// Movimenti in valuta estera: la richiesta è nella valuta originale, in database e nei saldi finisce sempre la
/// valuta del gruppo (EUR nei test).
/// </summary>
public class CurrencyTests
{
    private static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    private static EntryRequest Usd(EntryRequest req, decimal rate, string currency = "USD") =>
        req with { OriginalCurrency = currency, ExchangeRate = rate };

    private static async Task<Dictionary<string, string[]>> ErrorsAsync(HttpResponseMessage res)
    {
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("errors").EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value.EnumerateArray().Select(x => x.GetString()!).ToArray());
    }

    [Fact]
    public async Task Total_is_converted_with_half_away_from_zero_rounding()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");

        // 50,00 USD × 0,9225 = 46,125 → 46,13 (l'arrotondamento del banchiere darebbe 46,12).
        var e = await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 5000, anna.Id), 0.9225m));
        Assert.Equal(4613, e.TotalCents);
        Assert.Equal("USD", e.OriginalCurrency);
        Assert.Equal(5000, e.OriginalTotalCents);
        Assert.Equal(0.9225m, e.ExchangeRate);
        var share = Assert.Single(e.Shares);
        Assert.Equal(4613, share.AmountCents);
        Assert.Equal(5000, share.OriginalAmountCents);

        // 0,01 × 0,5 = 0,005 → 0,01; 0,03 × 0,5 = 0,015 → 0,02; 0,01 × 0,49 → 0,00.
        Assert.Equal(1, (await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 1, anna.Id), 0.5m))).TotalCents);
        Assert.Equal(2, (await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 3, anna.Id), 0.5m))).TotalCents);
        var zero = await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 1, anna.Id), 0.49m));
        Assert.Equal(0, zero.TotalCents);
        Assert.Equal(1, zero.OriginalTotalCents);
        // La quota resta, con l'importo originale: il movimento si riapre com'era.
        Assert.Equal((0L, 1L), (zero.Shares.Single().AmountCents, zero.Shares.Single().OriginalAmountCents!.Value));

        // Otto decimali, senza passare da double: 123.456,78 × 1,23456789 = 152.415,7763907942 → 152.415,78.
        Assert.Equal(15241578, (await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 12345678, anna.Id), 1.23456789m))).TotalCents);

        // Un movimento nella valuta del gruppo non ha nessuno dei campi.
        var plain = await g.AddEntryAsync(Requests.Expense(anna.Id, 1000, anna.Id));
        Assert.Null(plain.OriginalCurrency);
        Assert.Null(plain.OriginalTotalCents);
        Assert.Null(plain.ExchangeRate);
        Assert.Null(plain.Shares.Single().OriginalAmountCents);
    }

    [Fact]
    public async Task Exact_shares_in_original_currency_convert_to_exactly_the_converted_total()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");

        // 100,00 USD a 0,9225 = 92,25 €. Quote esatte in USD: 33,33 + 33,33 + 33,34.
        // In proporzione: 30,746925 / 30,746925 / 30,75615 → 30,74 + 30,74 + 30,75 = 92,23; i 2 centesimi
        // di resto vanno ai resti più grandi (Anna e Bruno).
        var e = await g.AddEntryAsync(Usd(
            Requests.Exact(EntryType.Expense, anna.Id, 10000, (carla.Id, 3334), (anna.Id, 3333), (bruno.Id, 3333)), 0.9225m));
        Assert.Equal(9225, e.TotalCents);
        Assert.Equal(["Anna", "Bruno", "Carla"], e.Shares.Select(s => s.MemberName));
        Assert.Equal([3075L, 3075L, 3075L], e.Shares.Select(s => s.AmountCents));
        Assert.Equal([3333L, 3333L, 3334L], e.Shares.Select(s => s.OriginalAmountCents!.Value));
        Assert.Equal(e.TotalCents, e.Shares.Sum(s => s.AmountCents));
        Assert.Equal(e.OriginalTotalCents, e.Shares.Sum(s => s.OriginalAmountCents));

        // A parità di resto vince il primo per nome: 1,00 USD in parti uguali a 0,51 = 0,51 € → Anna 0,26, Bruno 0,25.
        var tie = await g.AddEntryAsync(Usd(Requests.Expense(bruno.Id, 100, bruno.Id, anna.Id), 0.51m));
        Assert.Equal(51, tie.TotalCents);
        Assert.Equal(26, tie.Shares.Single(s => s.MemberId == anna.Id).AmountCents);
        Assert.Equal(25, tie.Shares.Single(s => s.MemberId == bruno.Id).AmountCents);

        // Pesi: prima la divisione in valuta originale (10,00 USD con pesi 2 e 1 → 6,67 e 3,33), poi la conversione.
        var weighted = await g.AddEntryAsync(Usd(new EntryRequest(new DateOnly(2026, 12, 2), EntryType.Expense, "Taxi", anna.Id, 1000,
            SplitMode.Weights, [new ShareInput(anna.Id, Weight: 2), new ShareInput(bruno.Id, Weight: 1)]), 1.1m));
        Assert.Equal(1100, weighted.TotalCents);
        Assert.Equal([667L, 333L], weighted.Shares.Select(s => s.OriginalAmountCents!.Value));
        Assert.Equal([734L, 366L], weighted.Shares.Select(s => s.AmountCents));

        // I saldi restano nella valuta del gruppo e sommano a zero.
        var balances = await g.BalancesAsync();
        Assert.Equal("EUR", balances.Currency);
        Assert.Equal(0, balances.Balances.Sum(b => b.BalanceCents));
        var byName = balances.Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents);
        Assert.Equal(9225 - 3075 - 26 + 1100 - 734, byName["Anna"]);
        Assert.Equal(-3075, byName["Carla"]);

        // In database: i centesimi nella valuta del gruppo, il cambio come numeric.
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(
            "SELECT total_cents, original_currency, original_total_cents, exchange_rate, version FROM entries WHERE id = @id", conn);
        cmd.Parameters.AddWithValue("id", e.Id);
        await using var reader = await cmd.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync());
        Assert.Equal((9225L, "USD", 10000L, 0.9225m, 1),
            (reader.GetInt64(0), reader.GetString(1), reader.GetInt64(2), reader.GetDecimal(3), reader.GetInt32(4)));
    }

    [Fact]
    public async Task Editing_without_changes_alters_nothing_and_snapshots_carry_the_new_fields()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var carla = await g.AddMemberAsync("Carla");
        var e = await g.AddEntryAsync(Usd(
            Requests.Exact(EntryType.Expense, anna.Id, 10001, (anna.Id, 1), (bruno.Id, 6667), (carla.Id, 3333)), 0.87654321m));

        // Il form riapre il movimento dagli importi originali del DTO (modalità "esatti") e lo rimanda uguale.
        var c = g.Client();
        var read = (await c.GetFromJsonAsync<EntryDto>($"/api/entries/{e.Id}"))!;
        var same = new EntryRequest(read.Date, read.Type, read.Description, read.PaidById, read.OriginalTotalCents!.Value, SplitMode.Exact,
            read.Shares.Select(s => new ShareInput(s.MemberId, s.OriginalAmountCents)).ToList(), read.Category,
            read.OriginalCurrency, read.ExchangeRate, read.Version);
        var res = await c.PutAsJsonAsync($"/api/entries/{e.Id}", same);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var after = (await res.Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Equal(read.TotalCents, after.TotalCents);
        Assert.Equal(read.Shares, after.Shares);
        Assert.Equal((read.OriginalCurrency, read.OriginalTotalCents, read.ExchangeRate), (after.OriginalCurrency, after.OriginalTotalCents, after.ExchangeRate));
        Assert.Equal(read.Version + 1, after.Version);

        // Snapshot dello storico con valuta, importi originali, cambio e versione.
        var history = await c.GetFromJsonAsync<List<AuditEventDto>>($"/api/entries/{e.Id}/history");
        var created = history![0].After!.Value;
        Assert.Equal("USD", created.GetProperty("originalCurrency").GetString());
        Assert.Equal(10001, created.GetProperty("originalTotalCents").GetInt64());
        Assert.Equal(0.87654321m, created.GetProperty("exchangeRate").GetDecimal());
        Assert.Equal(1, created.GetProperty("version").GetInt32());
        Assert.Equal(6667, created.GetProperty("shares")[1].GetProperty("originalAmountCents").GetInt64());
        // Nel "prima" letto dal database cambio (senza zeri finali) e quote sono scritti come nel "dopo" della creazione.
        var before = history[1].Before!.Value;
        Assert.Equal("0.87654321", before.GetProperty("exchangeRate").GetRawText());
        Assert.Equal(created.GetProperty("exchangeRate").GetRawText(), before.GetProperty("exchangeRate").GetRawText());
        Assert.Equal(created.GetProperty("shares").GetRawText(), before.GetProperty("shares").GetRawText());

        // Tornare alla valuta del gruppo toglie tutti i campi.
        var back = await c.PutAsJsonAsync($"/api/entries/{e.Id}", Requests.Expense(anna.Id, 900, anna.Id, bruno.Id));
        var plain = (await back.Content.ReadFromJsonAsync<EntryDto>())!;
        Assert.Null(plain.OriginalCurrency);
        Assert.Null(plain.ExchangeRate);
        Assert.All(plain.Shares, s => Assert.Null(s.OriginalAmountCents));
        Assert.Equal(900, plain.TotalCents);
    }

    [Fact]
    public async Task Currency_and_rate_are_validated()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var c = g.Client();
        var baseReq = Requests.Expense(anna.Id, 1000, anna.Id, bruno.Id);
        async Task<Dictionary<string, string[]>> Post(EntryRequest req) => await ErrorsAsync(await c.PostAsJsonAsync("/api/entries", req));

        Assert.Contains("exchangeRate", (await Post(baseReq with { OriginalCurrency = "USD" })).Keys);
        Assert.Contains("originalCurrency", (await Post(baseReq with { ExchangeRate = 1.1m })).Keys);
        Assert.Contains("originalCurrency", (await Post(Usd(baseReq, 1.1m, "US"))).Keys);
        Assert.Contains("originalCurrency", (await Post(Usd(baseReq, 1.1m, "U$D"))).Keys);
        Assert.Contains("originalCurrency", (await Post(Usd(baseReq, 1.1m, "DOLLARI"))).Keys);
        // Uguale alla valuta del gruppo (anche in minuscolo).
        Assert.Contains("valuta del gruppo", (await Post(Usd(baseReq, 1m, "eur")))["originalCurrency"][0]);
        Assert.Contains("exchangeRate", (await Post(Usd(baseReq, 0m))).Keys);
        Assert.Contains("exchangeRate", (await Post(Usd(baseReq, -1.5m))).Keys);
        Assert.Contains("8 decimali", (await Post(Usd(baseReq, 0.123456789m)))["exchangeRate"][0]);
        Assert.Contains("exchangeRate", (await Post(Usd(baseReq, 1_000_000.5m))).Keys);
        // Il totale convertito non può superare il massimo.
        Assert.Contains("totalCents", (await Post(Usd(baseReq with { TotalCents = Limits.MaxAmountCents }, 2m))).Keys);
        // Le quote esatte devono sommare al totale ORIGINALE; il messaggio usa la valuta originale.
        var mismatch = await Post(Usd(Requests.Exact(EntryType.Expense, anna.Id, 1000, (anna.Id, 500), (bruno.Id, 400)), 0.9m));
        Assert.Contains("9,00 USD", mismatch["shares"][0]);
        Assert.Contains("10,00 USD", mismatch["shares"][0]);
        Assert.Equal(0, (await c.GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.TotalCount);

        // Ammessi: codice in minuscolo (normalizzato), cambio al limite, cambio scritto con zeri finali.
        var ok = await g.AddEntryAsync(Usd(baseReq, 1.10000000m, " usd "));
        Assert.Equal("USD", ok.OriginalCurrency);
        Assert.Equal("1.1", ok.ExchangeRate!.Value.ToString(System.Globalization.CultureInfo.InvariantCulture));
        await g.AddEntryAsync(Usd(baseReq with { TotalCents = 1 }, Limits.MaxExchangeRate, "JPY"));

        // Il database rifiuta le combinazioni a metà anche fuori dall'API.
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        foreach (var sql in new[]
                 {
                     "UPDATE entries SET exchange_rate = NULL WHERE original_currency = 'USD'",
                     "UPDATE entries SET original_currency = 'usd' WHERE original_currency = 'USD'",
                     "UPDATE entries SET exchange_rate = 0 WHERE original_currency = 'USD'",
                     "UPDATE entries SET version = 0",
                     "UPDATE entry_shares SET original_amount_cents = -1",
                 })
        {
            await using var cmd = new NpgsqlCommand(sql, conn);
            var ex = await Assert.ThrowsAsync<PostgresException>(() => cmd.ExecuteNonQueryAsync());
            Assert.Equal(PostgresErrorCodes.CheckViolation, ex.SqlState);
        }
    }

    [Fact]
    public async Task Currencies_endpoint_lists_used_currencies_with_the_latest_rate()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var other = await app.CreateGroupAsync("Altro");
        var anna = await g.AddMemberAsync("Anna");
        var c = g.Client();
        Assert.Empty((await c.GetFromJsonAsync<List<EntryCurrencyDto>>("/api/entries/currencies"))!);

        var req = Requests.Expense(anna.Id, 1000, anna.Id);
        await g.AddEntryAsync(req);
        var first = await g.AddEntryAsync(Usd(req, 0.9m));
        await g.AddEntryAsync(Usd(req, 0.0062m, "JPY"));
        await g.AddEntryAsync(Usd(req, 0.92m));
        Assert.Equal([new EntryCurrencyDto("USD", 0.92m), new EntryCurrencyDto("JPY", 0.0062m)],
            await c.GetFromJsonAsync<List<EntryCurrencyDto>>("/api/entries/currencies"));

        // Vale l'ultimo movimento modificato, non l'ultimo creato.
        (await c.PutAsJsonAsync($"/api/entries/{first.Id}", Usd(req, 0.95m))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync($"/api/entries/{first.Id}", Usd(req, 1.25m, "GBP"))).EnsureSuccessStatusCode();
        Assert.Equal([new EntryCurrencyDto("GBP", 1.25m), new EntryCurrencyDto("USD", 0.92m), new EntryCurrencyDto("JPY", 0.0062m)],
            await c.GetFromJsonAsync<List<EntryCurrencyDto>>("/api/entries/currencies"));

        // Gli altri gruppi non vedono nulla; senza token niente.
        Assert.Empty((await other.Client().GetFromJsonAsync<List<EntryCurrencyDto>>("/api/entries/currencies"))!);
        Assert.Equal(HttpStatusCode.Unauthorized, (await app.Anonymous().GetAsync("/api/entries/currencies")).StatusCode);
    }

    [Fact]
    public async Task Export_reimported_keeps_currency_fields()
    {
        await using var app = new TestApp();
        var source = await app.CreateGroupAsync("Origine");
        var anna = await source.AddMemberAsync("Anna");
        var bruno = await source.AddMemberAsync("Bruno");
        var foreign = await source.AddEntryAsync(Usd(
            Requests.Exact(EntryType.Expense, anna.Id, 10000, (anna.Id, 3333), (bruno.Id, 6667)) with { Description = "Cena a New York" }, 0.9225m));
        var tiny = await source.AddEntryAsync(Usd(
            Requests.Exact(EntryType.Expense, bruno.Id, 301, (anna.Id, 1), (bruno.Id, 300)) with { Description = "Mancia" }, 0.1m));
        await source.AddEntryAsync(Requests.Expense(anna.Id, 1001, anna.Id, bruno.Id) with { Description = "Spesa in euro" });

        var exported = await source.Client().GetStringAsync("/api/export/entries.json");
        var rows = JsonNode.Parse(exported)!.AsArray();
        var row = rows.Single(r => r!["description"]!.GetValue<string>() == "Cena a New York")!;
        Assert.Equal("USD", row["original_currency"]!.GetValue<string>());
        Assert.Equal(100.00m, row["original_total"]!.GetValue<decimal>());
        Assert.Equal(0.9225m, row["exchange_rate"]!.GetValue<decimal>());
        Assert.Equal(92.25m, row["total"]!.GetValue<decimal>());
        Assert.Equal(33.33m, row["original_shares"]!["Anna"]!.GetValue<decimal>());
        Assert.Equal(66.67m, row["original_shares"]!["Bruno"]!.GetValue<decimal>());
        // I movimenti nella valuta del gruppo escono come prima, senza campi in più.
        var plainRow = rows.Single(r => r!["description"]!.GetValue<string>() == "Spesa in euro")!.AsObject();
        Assert.DoesNotContain(plainRow, p => p.Key.StartsWith("original_", StringComparison.Ordinal) || p.Key == "exchange_rate");

        var target = await app.CreateGroupAsync("Destinazione");
        var res = await target.Client().PostAsync("/api/import/tricount", Json(exported));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal(3, (await res.Content.ReadFromJsonAsync<ImportResultDto>())!.EntriesToImport);

        var imported = (await target.Client().GetFromJsonAsync<PagedResult<EntryDto>>("/api/entries"))!.Items;
        foreach (var original in new[] { foreign, tiny })
        {
            var copy = imported.Single(e => e.Description == original.Description);
            Assert.Equal((original.TotalCents, original.OriginalCurrency, original.OriginalTotalCents, original.ExchangeRate),
                (copy.TotalCents, copy.OriginalCurrency, copy.OriginalTotalCents, copy.ExchangeRate));
            Assert.Equal(original.Shares.Select(s => (s.MemberName, s.AmountCents, s.OriginalAmountCents)).Order(),
                copy.Shares.Select(s => (s.MemberName, s.AmountCents, s.OriginalAmountCents)).Order());
        }
        Assert.Null(imported.Single(e => e.Description == "Spesa in euro").OriginalCurrency);
        // Saldi uguali; un secondo import vede solo duplicati.
        Assert.Equal((await source.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents),
            (await target.BalancesAsync()).Balances.ToDictionary(b => b.MemberName, b => b.BalanceCents));
        var again = await (await target.Client().PostAsync("/api/import/tricount", Json(exported))).Content.ReadFromJsonAsync<ImportResultDto>();
        Assert.Equal((0, 3), (again!.EntriesToImport, again.Duplicates));

        // CSV: tre colonne dopo il totale, vuote per i movimenti nella valuta del gruppo.
        var csv = Encoding.UTF8.GetString((await source.Client().GetByteArrayAsync("/api/export/entries.csv"))[3..]);
        var lines = csv.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal("Data;Tipo;Descrizione;Categoria;Pagato da;Totale;Valuta originale;Totale originale;Cambio;Anna;Bruno", lines[0]);
        Assert.Contains(lines, l => l.Contains(";Cena a New York;;Anna;92,25;USD;100,00;0,9225;30,75;61,50"));
        Assert.Contains(lines, l => l.Contains(";Spesa in euro;;Anna;10,01;;;;5,01;5,00"));
    }

    [Fact]
    public async Task Import_rejects_incoherent_currency_fields()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        const string good = """
            { "date": "2026-12-05", "type": "expense", "description": "Hotel", "paid_by": "Anna", "total": 92.25,
              "shares": { "Anna": 30.75, "Bruno": 61.50 }, "original_currency": "USD", "original_total": 100,
              "exchange_rate": 0.9225, "original_shares": { "Anna": 33.33, "Bruno": 66.67 } }
            """;
        async Task<ImportResultDto> Import(Action<JsonObject> change)
        {
            var row = JsonNode.Parse(good)!.AsObject();
            change(row);
            var res = await g.Client().PostAsync("/api/import/tricount?dryRun=true", Json(new JsonArray(row).ToJsonString()));
            return (await res.Content.ReadFromJsonAsync<ImportResultDto>())!;
        }

        Assert.Empty((await Import(_ => { })).Errors);
        Assert.Contains("incompleta", (await Import(r => r.Remove("exchange_rate"))).Errors.Single().Message);
        Assert.Contains("incompleta", (await Import(r => r.Remove("original_shares"))).Errors.Single().Message);
        Assert.Contains("Valuta originale non valida", (await Import(r => r["original_currency"] = "usd")).Errors.Single().Message);
        Assert.Contains("Cambio non valido", (await Import(r => r["exchange_rate"] = 0)).Errors.Single().Message);
        Assert.Contains("Cambio non valido", (await Import(r => r["exchange_rate"] = "0.9225")).Errors.Single().Message);
        Assert.Contains("convertito", (await Import(r => r["exchange_rate"] = 0.93)).Errors.Single().Message);
        Assert.Contains("quote originali", (await Import(r => r["original_shares"]!["Anna"] = 33.34)).Errors.Single().Message);
        Assert.Contains("Totale originale non valido", (await Import(r => r["original_total"] = 100.001)).Errors.Single().Message);
        Assert.Contains("non una quota originale", (await Import(r => r["original_shares"] = new JsonObject { ["Bruno"] = 100 })).Errors.Single().Message);
        // La valuta originale non può essere quella del gruppo di destinazione.
        var same = await Import(r => r["original_currency"] = "EUR");
        Assert.Contains("valuta di questo gruppo", same.Errors.Single().Message);
        Assert.Equal(1, same.Errors.Single().Row);
        Assert.Empty((await g.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
    }

    [Fact]
    public async Task Admin_can_fix_the_group_currency_without_converting_amounts()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Viaggio");
        var anna = await g.AddMemberAsync("Anna");
        await g.AddEntryAsync(Requests.Expense(anna.Id, 1234, anna.Id));
        var usd = await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 1000, anna.Id), 0.9m));
        var admin = app.Admin();

        var res = await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Currency: "chf"));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var dto = (await res.Content.ReadFromJsonAsync<AdminGroupDto>())!;
        Assert.Equal(("CHF", "Viaggio", false), (dto.Currency, dto.Name, dto.IsArchived));
        Assert.Equal("CHF", (await g.Client().GetFromJsonAsync<MeDto>("/api/me"))!.Group.Currency);
        // Solo l'etichetta: gli importi sono quelli di prima.
        var balances = await g.BalancesAsync();
        Assert.Equal("CHF", balances.Currency);
        Assert.Equal(1234 + 900, balances.Balances.Single().PaidCents);

        // Nello storico come le altre modifiche del gruppo.
        var audit = await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=group&action=updated");
        var ev = Assert.Single(audit!.Items);
        Assert.Equal("admin", ev.Actor);
        Assert.Equal("EUR", ev.Before!.Value.GetProperty("currency").GetString());
        Assert.Equal("CHF", ev.After!.Value.GetProperty("currency").GetString());

        // La stessa valuta di nuovo: nessun evento. Valori non validi: 400.
        Assert.Equal(HttpStatusCode.OK, (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Currency: "CHF"))).StatusCode);
        Assert.Equal(1, (await g.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?entityType=group&action=updated"))!.TotalCount);
        foreach (var bad in new[] { "", "  ", "CH", "FRANCHI", "C4F" })
            Assert.Equal(HttpStatusCode.BadRequest,
                (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Currency: bad))).StatusCode);

        // Esiste un movimento con valuta originale USD: il gruppo non può diventare USD, nemmeno se il movimento è eliminato.
        var conflict = await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest("Altro nome", Currency: "USD"));
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        Assert.Contains("USD", await conflict.Content.ReadAsStringAsync());
        (await g.Client().DeleteAsync($"/api/entries/{usd.Id}")).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Conflict,
            (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest(Currency: "USD"))).StatusCode);
        // Il 409 non ha cambiato nulla, nemmeno il nome mandato insieme.
        var me = (await g.Client().GetFromJsonAsync<MeDto>("/api/me"))!.Group;
        Assert.Equal(("Viaggio", "CHF"), (me.Name, me.Currency));

        // Rinomina e archiviazione senza valuta restano come prima; un movimento in EUR ora è in valuta estera.
        Assert.Equal("CHF", (await (await admin.PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest("Svizzera")))
            .Content.ReadFromJsonAsync<AdminGroupDto>())!.Currency);
        Assert.Equal("EUR", (await g.AddEntryAsync(Usd(Requests.Expense(anna.Id, 100, anna.Id), 0.95m, "EUR"))).OriginalCurrency);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await g.Client().PostAsJsonAsync("/api/entries", Usd(Requests.Expense(anna.Id, 100, anna.Id), 1m, "CHF"))).StatusCode);
    }

    [Fact]
    public async Task Audit_events_expose_revert_and_batch_fields()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        await g.AddMemberAsync("Anna");
        var c = g.Client();

        using var doc = JsonDocument.Parse(await c.GetStringAsync("/api/audit"));
        var first = doc.RootElement.GetProperty("items")[0];
        Assert.Equal(JsonValueKind.Null, first.GetProperty("revertsEventId").ValueKind);
        Assert.Equal(JsonValueKind.Null, first.GetProperty("batchId").ValueKind);
        // L'azione "reverted" fa parte del contratto (filtro compreso), anche se nessuno la scrive ancora.
        Assert.Equal("reverted", AuditAction.Reverted.ToWire());
        Assert.Equal(0, (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=reverted"))!.TotalCount);

        // Le colonne nuove accettano valori e il trigger append-only resta com'è.
        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        var batch = Guid.NewGuid();
        await using (var insert = new NpgsqlCommand(
                         """
                         INSERT INTO audit_events (group_id, created_at, actor, actor_verified, action, entity_type, entity_id, reverts_event_id, batch_id)
                         SELECT group_id, now(), 'admin', false, 'reverted', entity_type, entity_id, id, @batch FROM audit_events ORDER BY id DESC LIMIT 1
                         """, conn))
        {
            insert.Parameters.AddWithValue("batch", batch);
            Assert.Equal(1, await insert.ExecuteNonQueryAsync());
        }
        var reverted = Assert.Single((await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=reverted"))!.Items);
        Assert.Equal(AuditAction.Reverted, reverted.Action);
        Assert.Equal(batch, reverted.BatchId);
        Assert.NotNull(reverted.RevertsEventId);
        Assert.StartsWith("Data e ora;Attore;Azione;Tipo;Id;Prima;Dopo;Evento annullato;Operazione;Verificato",
            Encoding.UTF8.GetString((await c.GetByteArrayAsync("/api/export/audit.csv"))[3..]));
        await using var update = new NpgsqlCommand("UPDATE audit_events SET batch_id = NULL", conn);
        await Assert.ThrowsAsync<PostgresException>(() => update.ExecuteNonQueryAsync());
    }
}
