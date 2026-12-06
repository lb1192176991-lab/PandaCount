using System.Globalization;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Import del JSON esportato da Tricount (array di <see cref="TricountEntry"/>).
/// Tutto o niente: con una sola riga sbagliata non si importa nulla.
/// </summary>
public sealed class ImportService(
    PandaCountDbContext db,
    AuditWriter audit,
    MemberService members,
    GroupContext group,
    TimeProvider time)
{
    /// <summary>Dimensione massima del file da importare (5 MB).</summary>
    public const long MaxFileBytes = 5 * 1024 * 1024;

    /// <summary>Numero massimo di movimenti in un import.</summary>
    public const int MaxRows = 10_000;

    public const int MaxDescriptionLength = 500;
    public const int MaxCategoryLength = 100;

    private sealed record ParsedRow(
        int Row,
        DateOnly Date,
        EntryType Type,
        string Description,
        string? Category,
        string PaidBy,
        long TotalCents,
        IReadOnlyList<(string Name, long Cents)> Shares);

    public async Task<ImportResultDto> ImportAsync(Stream json, bool dryRun, CancellationToken ct)
    {
        JsonDocument doc;
        try
        {
            doc = await JsonDocument.ParseAsync(json, new JsonDocumentOptions { AllowTrailingCommas = true }, ct);
        }
        catch (JsonException ex)
        {
            return Failed(dryRun, 0, [new ImportRowError(0, $"Il file non è un JSON valido: {ex.Message}")]);
        }

        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
                return Failed(dryRun, 0, [new ImportRowError(0, "Il file deve contenere un array di movimenti, come l'export di Tricount.")]);

            var count = doc.RootElement.GetArrayLength();
            if (count > MaxRows)
                return Failed(dryRun, count, [new ImportRowError(0, $"Troppi movimenti: {count} (massimo {MaxRows} per import).")]);

            var rows = new List<ParsedRow>();
            var errors = new List<ImportRowError>();
            var index = 0;
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                index++;
                var rowErrors = new List<string>();
                var parsed = ParseRow(index, el, rowErrors);
                if (parsed is null) errors.AddRange(rowErrors.Select(m => new ImportRowError(index, m)));
                else rows.Add(parsed);
            }

            if (errors.Count > 0) return Failed(dryRun, index, errors);
            return await ApplyAsync(rows, dryRun, ct);
        }
    }

    private async Task<ImportResultDto> ApplyAsync(List<ParsedRow> rows, bool dryRun, CancellationToken ct)
    {
        await using var tx = dryRun ? null : await db.Database.BeginTransactionAsync(ct);

        var existingMembers = await db.Members.Where(m => m.GroupId == group.GroupId).ToListAsync(ct);
        var byName = existingMembers.ToDictionary(m => m.Name, StringComparer.Ordinal);
        var newMemberNames = rows
            .SelectMany(r => r.Shares.Select(s => s.Name).Prepend(r.PaidBy))
            .Where(n => !byName.ContainsKey(n))
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal)
            .ToList();

        // Duplicati: conteggio per chiave (data, descrizione, pagante, totale, quote), così un file
        // che contiene davvero due movimenti identici viene importato correttamente e rilanciarlo li salta entrambi.
        var existing = await db.Entries.AsNoTracking()
            .Where(e => e.GroupId == group.GroupId && e.DeletedAt == null)
            .Select(e => new
            {
                e.Date,
                e.Description,
                PaidBy = e.PaidBy!.Name,
                e.TotalCents,
                Shares = e.Shares.Select(s => new { s.Member!.Name, s.AmountCents }).ToList(),
            })
            .ToListAsync(ct);
        var available = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var e in existing)
        {
            var key = Key(e.Date, e.Description, e.PaidBy, e.TotalCents, e.Shares.Select(s => (s.Name, s.AmountCents)));
            available[key] = available.GetValueOrDefault(key) + 1;
        }

        var toImport = new List<ParsedRow>();
        var duplicates = 0;
        foreach (var r in rows)
        {
            var key = Key(r.Date, r.Description, r.PaidBy, r.TotalCents, r.Shares);
            if (available.GetValueOrDefault(key) > 0)
            {
                available[key]--;
                duplicates++;
            }
            else toImport.Add(r);
        }

        if (dryRun)
            return new ImportResultDto(true, false, rows.Count, toImport.Count, duplicates, newMemberNames, []);

        foreach (var name in newMemberNames)
        {
            var m = members.NewMember(name);
            db.Members.Add(m);
            byName[name] = m;
            audit.Add(AuditAction.Created, AuditEntityType.Member, m.Id.ToString(), null, Mapping.ToDto(m));
        }

        var now = time.GetUtcNow();
        foreach (var r in toImport)
        {
            var entry = new Entry
            {
                Id = Guid.CreateVersion7(),
                GroupId = group.GroupId,
                Date = r.Date,
                Type = r.Type,
                Description = r.Description,
                Category = r.Category,
                PaidById = byName[r.PaidBy].Id,
                PaidBy = byName[r.PaidBy],
                TotalCents = r.TotalCents,
                CreatedAt = now,
                UpdatedAt = now,
            };
            foreach (var (name, cents) in r.Shares.Where(s => s.Cents != 0))
                entry.Shares.Add(new EntryShare { EntryId = entry.Id, MemberId = byName[name].Id, Member = byName[name], AmountCents = cents });
            db.Entries.Add(entry);
            audit.Add(AuditAction.Imported, AuditEntityType.Entry, entry.Id.ToString(), null, Mapping.ToDto(entry));
        }

        var summary = new
        {
            source = "tricount",
            totalRows = rows.Count,
            imported = toImport.Count,
            duplicates,
            newMembers = newMemberNames,
        };
        audit.Add(AuditAction.Imported, AuditEntityType.Import, Guid.CreateVersion7().ToString(), null, summary);

        await db.SaveChangesAsync(ct);
        await tx!.CommitAsync(ct);
        return new ImportResultDto(false, true, rows.Count, toImport.Count, duplicates, newMemberNames, []);
    }

    private static ImportResultDto Failed(bool dryRun, int rows, IReadOnlyList<ImportRowError> errors) =>
        new(dryRun, false, rows, 0, 0, [], errors);

    private static string Key(DateOnly date, string description, string paidBy, long total, IEnumerable<(string Name, long Cents)> shares) =>
        JsonSerializer.Serialize(new object[]
        {
            date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            description,
            paidBy,
            total,
            shares.Where(s => s.Cents != 0).OrderBy(s => s.Name, StringComparer.Ordinal).Select(s => new object[] { s.Name, s.Cents }).ToArray(),
        });

    private static ParsedRow? ParseRow(int row, JsonElement el, List<string> errors)
    {
        if (el.ValueKind != JsonValueKind.Object)
        {
            errors.Add("La riga non è un oggetto JSON.");
            return null;
        }

        DateOnly date = default;
        var dateText = GetString(el, "date");
        if (dateText is null || !DateOnly.TryParseExact(dateText, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date))
            errors.Add($"Data non valida: \"{dateText}\" (formato atteso AAAA-MM-GG).");

        var typeText = GetString(el, "type") ?? EntryType.Expense.ToWire();
        if (!EnumStrings.TryParseWire<EntryType>(typeText, out var type))
            errors.Add($"Tipo sconosciuto: \"{typeText}\" (ammessi: expense, transfer, income).");

        var description = GetString(el, "description");
        if (description is null) errors.Add("Descrizione mancante.");
        else if (description.Length > MaxDescriptionLength) errors.Add($"Descrizione più lunga di {MaxDescriptionLength} caratteri.");

        var category = GetString(el, "category");
        if (category is { Length: > MaxCategoryLength }) errors.Add($"Categoria più lunga di {MaxCategoryLength} caratteri.");
        if (string.IsNullOrWhiteSpace(category)) category = null;

        var paidBy = GetString(el, "paid_by")?.Trim();
        if (string.IsNullOrEmpty(paidBy)) errors.Add("Pagante mancante.");
        else if (paidBy.Length > MemberService.MaxNameLength) errors.Add("Nome del pagante troppo lungo.");

        long total = 0;
        if (!el.TryGetProperty("total", out var totalEl) || totalEl.ValueKind != JsonValueKind.Number || !totalEl.TryGetDecimal(out var totalDec))
            errors.Add("Totale mancante o non numerico.");
        else if (!Money.TryToCents(totalDec, out total))
            errors.Add($"Totale con più di due decimali: {totalEl.GetRawText()}.");
        else if (total < 0)
            errors.Add("Il totale non può essere negativo.");

        var shares = new List<(string Name, long Cents)>();
        if (!el.TryGetProperty("shares", out var sharesEl) || sharesEl.ValueKind != JsonValueKind.Object)
            errors.Add("Quote mancanti (serve un oggetto nome → importo).");
        else
        {
            foreach (var p in sharesEl.EnumerateObject())
            {
                var name = p.Name.Trim();
                if (name.Length == 0 || name.Length > MemberService.MaxNameLength)
                    errors.Add($"Nome non valido nelle quote: \"{p.Name}\".");
                else if (p.Value.ValueKind != JsonValueKind.Number || !p.Value.TryGetDecimal(out var dec))
                    errors.Add($"Quota di {name} non numerica.");
                else if (!Money.TryToCents(dec, out var cents))
                    errors.Add($"Quota di {name} con più di due decimali: {p.Value.GetRawText()}.");
                else if (cents < 0)
                    errors.Add($"La quota di {name} non può essere negativa.");
                else if (shares.Any(s => s.Name == name))
                    errors.Add($"{name} compare più volte nelle quote.");
                else
                    shares.Add((name, cents));
            }
        }

        if (errors.Count == 0)
        {
            var sum = shares.Sum(s => s.Cents);
            if (sum != total)
                errors.Add($"La somma delle quote ({Money.Format(sum)}) è diversa dal totale ({Money.Format(total)}).");
            else if (total > 0 && shares.All(s => s.Cents == 0))
                errors.Add("Nessuna quota indicata.");
        }

        return errors.Count > 0
            ? null
            : new ParsedRow(row, date, type, description!, category, paidBy!, total, shares);
    }

    private static string? GetString(JsonElement el, string name) =>
        el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
}
