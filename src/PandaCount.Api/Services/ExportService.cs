using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Export dei movimenti (JSON nel formato Tricount, CSV per Excel) e dello storico modifiche.
/// </summary>
public sealed class ExportService(EntryService entries, AuditService audit)
{
    public static readonly JsonSerializerOptions ExportJson = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping, // emoji leggibili nel file
    };

    private static readonly UTF8Encoding Utf8WithBom = new(encoderShouldEmitUTF8Identifier: true);

    /// <summary>Movimenti nel formato dell'import (importi decimali in euro).</summary>
    public async Task<List<TricountEntry>> EntriesAsTricountAsync(EntryFilter filter, CancellationToken ct)
    {
        var list = await entries.Query(filter).AsSplitQuery().ToListAsync(ct);
        return list.Select(e => new TricountEntry
        {
            Date = e.Date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            // I transfer escono come "reimbursement", come nel file rimborsi di Tricount.
            Type = e.Type == EntryType.Transfer ? ImportService.ReimbursementType : e.Type.ToWire(),
            Description = e.Description,
            Category = e.Category,
            PaidBy = e.PaidBy!.Name,
            Total = Money.ToDecimal(e.TotalCents),
            Shares = e.Shares.ToDictionary(s => s.Member!.Name, s => Money.ToDecimal(s.AmountCents)),
            // Movimenti in valuta estera: i campi in più fanno sì che il file reimportato li conservi.
            OriginalCurrency = e.OriginalCurrency,
            OriginalTotal = e.OriginalTotalCents is { } originalTotal ? Money.ToDecimal(originalTotal) : null,
            ExchangeRate = Money.NormalizeRate(e.ExchangeRate),
            OriginalShares = e.OriginalCurrency is null
                ? null
                : e.Shares.ToDictionary(s => s.Member!.Name, s => Money.ToDecimal(s.OriginalAmountCents ?? 0)),
            Deleted = e.DeletedAt is not null,
        }).ToList();
    }

    public async Task<byte[]> EntriesJsonAsync(EntryFilter filter, CancellationToken ct) =>
        JsonSerializer.SerializeToUtf8Bytes(await EntriesAsTricountAsync(filter, ct), ExportJson);

    /// <summary>
    /// CSV per Excel in italiano: separatore ';', BOM UTF-8, importi con la virgola,
    /// una colonna per membro con la sua quota. Totale e quote sono nella valuta del gruppo; per i movimenti in
    /// valuta estera le colonne "Valuta originale", "Totale originale" e "Cambio" dicono da dove arrivano.
    /// </summary>
    public async Task<byte[]> EntriesCsvAsync(EntryFilter filter, CancellationToken ct)
    {
        var list = await entries.Query(filter).AsSplitQuery().ToListAsync(ct);
        var memberNames = list
            .SelectMany(e => e.Shares.Select(s => s.Member!.Name).Prepend(e.PaidBy!.Name))
            .Distinct()
            .Order(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var sb = new StringBuilder();
        var header = new List<string> { "Data", "Tipo", "Descrizione", "Categoria", "Pagato da", "Totale", "Valuta originale", "Totale originale", "Cambio" };
        header.AddRange(memberNames.Select(Text));
        if (filter.IncludeDeleted == true) header.Add("Cancellato il");
        AppendRow(sb, header);

        foreach (var e in list)
        {
            var shares = e.Shares.ToDictionary(s => s.Member!.Name, s => s.AmountCents);
            var row = new List<string>
            {
                e.Date.ToString("dd/MM/yyyy", CultureInfo.InvariantCulture),
                e.Type.ToWire(),
                Text(e.Description),
                Text(e.Category ?? ""),
                Text(e.PaidBy!.Name),
                Money.FormatCsv(e.TotalCents),
                e.OriginalCurrency ?? "",
                e.OriginalTotalCents is { } originalTotal ? Money.FormatCsv(originalTotal) : "",
                e.ExchangeRate is { } rate ? Money.FormatRateCsv(rate) : "",
            };
            row.AddRange(memberNames.Select(n => shares.TryGetValue(n, out var c) ? Money.FormatCsv(c) : ""));
            if (filter.IncludeDeleted == true) row.Add(e.DeletedAt is { } d ? FormatLocal(d) : "");
            AppendRow(sb, row);
        }

        return Utf8WithBom.GetPreamble().Concat(Encoding.UTF8.GetBytes(sb.ToString())).ToArray();
    }

    public async Task<byte[]> AuditJsonAsync(AuditFilter filter, CancellationToken ct)
    {
        var list = await audit.Query(filter).ToListAsync(ct);
        return JsonSerializer.SerializeToUtf8Bytes(list.Select(AuditWriter.ToDto).ToList(), ExportJson);
    }

    public async Task<byte[]> AuditCsvAsync(AuditFilter filter, CancellationToken ct)
    {
        var list = await audit.Query(filter).ToListAsync(ct);
        var sb = new StringBuilder();
        AppendRow(sb, ["Data e ora", "Attore", "Azione", "Tipo", "Id", "Prima", "Dopo", "Evento annullato", "Operazione", "Verificato"]);
        foreach (var a in list)
        {
            AppendRow(sb,
            [
                FormatLocal(a.CreatedAt),
                Text(a.Actor),
                a.Action.ToWire(),
                a.EntityType.ToWire(),
                a.EntityId ?? "",
                Text(a.Before ?? ""),
                Text(a.After ?? ""),
                a.RevertsEventId?.ToString(CultureInfo.InvariantCulture) ?? "",
                a.BatchId?.ToString() ?? "",
                a.ActorVerified ? "sì" : "no",
            ]);
        }
        return Utf8WithBom.GetPreamble().Concat(Encoding.UTF8.GetBytes(sb.ToString())).ToArray();
    }

    /// <summary>Ora locale del container (variabile TZ).</summary>
    private static string FormatLocal(DateTimeOffset t) =>
        TimeZoneInfo.ConvertTime(t, TimeZoneInfo.Local).ToString("dd/MM/yyyy HH:mm:ss", CultureInfo.InvariantCulture);

    /// <summary>Evita che Excel interpreti come formula un testo inserito dagli utenti.</summary>
    private static string Text(string s) =>
        s.Length > 0 && s[0] is '=' or '+' or '-' or '@' or '\t' or '\r' ? "'" + s : s;

    private static void AppendRow(StringBuilder sb, IEnumerable<string> fields)
    {
        sb.AppendJoin(';', fields.Select(Escape));
        sb.Append("\r\n");
    }

    private static string Escape(string field) =>
        field.IndexOfAny([';', '"', '\n', '\r']) >= 0 ? "\"" + field.Replace("\"", "\"\"") + "\"" : field;
}
