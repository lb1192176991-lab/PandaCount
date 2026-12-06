using System.Globalization;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>Un file da importare: nome (dal multipart, null per un corpo JSON) e contenuto.</summary>
public sealed record ImportFile(string? Name, Stream Content);

/// <summary>
/// Import del JSON esportato da Tricount (array di <see cref="TricountEntry"/>), anche da più file insieme
/// (es. spese + rimborsi). Tutto o niente: con una sola riga sbagliata in uno qualsiasi dei file non si importa nulla.
/// </summary>
public sealed class ImportService(
    PandaCountDbContext db,
    AuditWriter audit,
    MemberService members,
    GroupContext group,
    TimeProvider time)
{
    /// <summary>Dimensione massima della richiesta di import, sommando tutti i file (5 MB).</summary>
    public const long MaxFileBytes = 5 * 1024 * 1024;

    /// <summary>Numero massimo di righe in un import (sommando tutti i file).</summary>
    public const int MaxRows = 10_000;

    public const int MaxDescriptionLength = 500;
    public const int MaxCategoryLength = 100;

    /// <summary>Tipo del file rimborsi di Tricount: diventa un <see cref="EntryType.Transfer"/>.</summary>
    public const string ReimbursementType = "reimbursement";

    private sealed record ParsedRow(
        int Row,
        DateOnly Date,
        EntryType Type,
        string Description,
        string? Category,
        string PaidBy,
        long TotalCents,
        IReadOnlyList<(string Name, long Cents)> Shares);

    public Task<ImportResultDto> ImportAsync(Stream json, bool dryRun, CancellationToken ct) =>
        ImportAsync([new ImportFile(null, json)], dryRun, ct);

    public async Task<ImportResultDto> ImportAsync(IReadOnlyList<ImportFile> files, bool dryRun, CancellationToken ct)
    {
        var rows = new List<ParsedRow>();
        var errors = new List<ImportRowError>();
        var totalRows = 0;
        var skippedDeleted = 0;

        foreach (var file in files)
        {
            JsonDocument doc;
            try
            {
                doc = await JsonDocument.ParseAsync(file.Content, new JsonDocumentOptions { AllowTrailingCommas = true }, ct);
            }
            catch (JsonException ex)
            {
                errors.Add(new ImportRowError(0, $"Il file non è un JSON valido: {ex.Message}", file.Name));
                continue;
            }

            using (doc)
            {
                if (doc.RootElement.ValueKind != JsonValueKind.Array)
                {
                    errors.Add(new ImportRowError(0, "Il file deve contenere un array di movimenti, come il file esportato da Tricount.", file.Name));
                    continue;
                }

                totalRows += doc.RootElement.GetArrayLength();
                if (totalRows > MaxRows)
                    return Failed(dryRun, totalRows, [new ImportRowError(0, $"Troppi movimenti: {totalRows} (massimo {MaxRows} per importazione).", file.Name)]);

                var index = 0;
                foreach (var el in doc.RootElement.EnumerateArray())
                {
                    ct.ThrowIfCancellationRequested();
                    index++;
                    if (IsDeleted(el))
                    {
                        skippedDeleted++;
                        continue;
                    }
                    var rowErrors = new List<string>();
                    var parsed = ParseRow(index, el, rowErrors);
                    if (parsed is null) errors.AddRange(rowErrors.Select(m => new ImportRowError(index, m, file.Name)));
                    else rows.Add(parsed);
                }
            }
        }

        if (errors.Count > 0) return Failed(dryRun, totalRows, errors);
        return await ApplyAsync(rows, totalRows, skippedDeleted, dryRun, ct);
    }

    private async Task<ImportResultDto> ApplyAsync(List<ParsedRow> rows, int totalRows, int skippedDeleted, bool dryRun, CancellationToken ct)
    {
        await using var tx = dryRun ? null : await db.Database.BeginTransactionAsync(ct);
        if (!dryRun)
        {
            // Un import alla volta per gruppo: senza questo lock due import paralleli dello stesso file
            // vedrebbero entrambi zero duplicati e li salverebbero due volte. Il lock si libera al commit/rollback.
            var key = group.GroupId.ToString();
            await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_xact_lock(hashtextextended({key}, 0))", ct);
        }

        // Membri e duplicati si leggono DOPO il lock, così vedono quello che ha salvato un import concorrente.
        var existingMembers = await db.Members.Where(m => m.GroupId == group.GroupId).ToListAsync(ct);
        var byName = existingMembers.ToDictionary(m => m.Name, StringComparer.Ordinal);
        var newMemberNames = rows
            .SelectMany(r => r.Shares.Select(s => s.Name).Prepend(r.PaidBy))
            .Where(n => !byName.ContainsKey(n))
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal)
            .ToList();
        if (newMemberNames.Count > Limits.MaxNewMembersPerImport)
            return Failed(dryRun, totalRows, [new ImportRowError(0,
                $"L'importazione creerebbe {newMemberNames.Count} membri nuovi (massimo {Limits.MaxNewMembersPerImport}).")]);

        // Duplicati: conteggio per chiave (data, tipo, descrizione, pagante, totale, quote), così un file
        // che contiene davvero due movimenti identici viene importato correttamente e rilanciarlo li salta entrambi.
        var existing = await db.Entries.AsNoTracking()
            .Where(e => e.GroupId == group.GroupId && e.DeletedAt == null)
            .Select(e => new
            {
                e.Date,
                e.Type,
                e.Description,
                PaidBy = e.PaidBy!.Name,
                e.TotalCents,
                Shares = e.Shares.Select(s => new { s.Member!.Name, s.AmountCents }).ToList(),
            })
            .ToListAsync(ct);
        var available = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var e in existing)
        {
            var key = Key(e.Date, e.Type, e.Description, e.PaidBy, e.TotalCents, e.Shares.Select(s => (s.Name, s.AmountCents)));
            available[key] = available.GetValueOrDefault(key) + 1;
        }

        var toImport = new List<ParsedRow>();
        var duplicates = 0;
        foreach (var r in rows)
        {
            ct.ThrowIfCancellationRequested();
            var key = Key(r.Date, r.Type, r.Description, r.PaidBy, r.TotalCents, r.Shares);
            if (available.GetValueOrDefault(key) > 0)
            {
                available[key]--;
                duplicates++;
            }
            else toImport.Add(r);
        }

        if (dryRun)
            return new ImportResultDto(true, false, totalRows, toImport.Count, duplicates, newMemberNames, [], skippedDeleted);

        foreach (var name in newMemberNames)
        {
            var m = members.NewMember(name);
            db.Members.Add(m);
            byName[name] = m;
            audit.Add(AuditAction.Created, AuditEntityType.Member, m.Id.ToString(), null, Mapping.ToSnapshot(m));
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
            totalRows,
            imported = toImport.Count,
            duplicates,
            skippedDeleted,
            newMembers = newMemberNames,
        };
        audit.Add(AuditAction.Imported, AuditEntityType.Import, Guid.CreateVersion7().ToString(), null, summary);

        await db.SaveChangesAsync(ct);
        await tx!.CommitAsync(ct);
        return new ImportResultDto(false, true, totalRows, toImport.Count, duplicates, newMemberNames, [], skippedDeleted);
    }

    private static ImportResultDto Failed(bool dryRun, int rows, IReadOnlyList<ImportRowError> errors) =>
        new(dryRun, false, rows, 0, 0, [], errors, 0);

    private static string Key(DateOnly date, EntryType type, string description, string paidBy, long total, IEnumerable<(string Name, long Cents)> shares) =>
        JsonSerializer.Serialize(new object[]
        {
            date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            type.ToWire(),
            description,
            paidBy,
            total,
            shares.Where(s => s.Cents != 0).OrderBy(s => s.Name, StringComparer.Ordinal).Select(s => new object[] { s.Name, s.Cents }).ToArray(),
        });

    /// <summary>Righe con <c>"deleted": true</c> (export di PandaCount con includeDeleted=true): si saltano.</summary>
    private static bool IsDeleted(JsonElement el) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty("deleted", out var d) && d.ValueKind == JsonValueKind.True;

    private static ParsedRow? ParseRow(int row, JsonElement el, List<string> errors)
    {
        try
        {
            return ParseRowCore(row, el, errors);
        }
        catch (InvalidOperationException)
        {
            // System.Text.Json non riesce a convertire in stringa un surrogato UTF-16 isolato (es. "\ud800").
            errors.Add("Testo non valido: contiene caratteri Unicode spezzati (surrogati isolati).");
            return null;
        }
    }

    private static ParsedRow? ParseRowCore(int row, JsonElement el, List<string> errors)
    {
        if (el.ValueKind != JsonValueKind.Object)
        {
            errors.Add("La riga non è un oggetto JSON.");
            return null;
        }

        DateOnly date = default;
        var dateText = GetString(el, "date");
        if (dateText is null || !DateOnly.TryParseExact(dateText, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date))
            errors.Add($"Data non valida: \"{Clip(dateText)}\" (formato atteso AAAA-MM-GG).");

        var typeText = GetString(el, "type") ?? EntryType.Expense.ToWire();
        EntryType type;
        if (typeText == ReimbursementType) type = EntryType.Transfer;
        else if (!EnumStrings.TryParseWire(typeText, out type))
            errors.Add($"Tipo sconosciuto: \"{Clip(typeText)}\" (ammessi: expense, transfer, income, reimbursement).");

        // Stessa normalizzazione dell'API: spazi esterni tolti, descrizione vuota rifiutata.
        var description = GetString(el, "description")?.Trim();
        if (string.IsNullOrEmpty(description)) errors.Add("Descrizione mancante o vuota.");
        else if (description.Length > MaxDescriptionLength) errors.Add($"Descrizione più lunga di {MaxDescriptionLength} caratteri.");
        else if (!Limits.IsCleanText(description)) errors.Add("La descrizione contiene caratteri non ammessi.");

        var category = GetString(el, "category")?.Trim();
        if (string.IsNullOrEmpty(category)) category = null;
        else if (category.Length > MaxCategoryLength) errors.Add($"Categoria più lunga di {MaxCategoryLength} caratteri.");
        else if (!Limits.IsCleanText(category)) errors.Add("La categoria contiene caratteri non ammessi.");

        var paidBy = GetString(el, "paid_by")?.Trim();
        if (string.IsNullOrEmpty(paidBy)) errors.Add("Pagante mancante.");
        else if (paidBy.Length > MemberService.MaxNameLength) errors.Add("Nome del pagante troppo lungo.");
        else if (!Limits.IsCleanText(paidBy)) errors.Add("Il nome del pagante contiene caratteri non ammessi.");

        long total = 0;
        if (!el.TryGetProperty("total", out var totalEl) || totalEl.ValueKind != JsonValueKind.Number || !totalEl.TryGetDecimal(out var totalDec))
            errors.Add("Totale mancante o non numerico.");
        else if (!Money.TryToCents(totalDec, out total))
            errors.Add($"Totale non valido: {Clip(totalEl.GetRawText())} (al massimo due decimali e {Money.Format(Limits.MaxAmountCents)}).");
        else if (total < 0)
            errors.Add("Il totale non può essere negativo.");
        else if (total > Limits.MaxAmountCents)
            errors.Add($"Il totale supera il massimo di {Money.Format(Limits.MaxAmountCents)}.");

        var shares = new List<(string Name, long Cents)>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (!el.TryGetProperty("shares", out var sharesEl) || sharesEl.ValueKind != JsonValueKind.Object)
            errors.Add("Quote mancanti (serve un oggetto nome → importo).");
        else
        {
            var count = 0;
            foreach (var p in sharesEl.EnumerateObject())
            {
                if (++count > Limits.MaxSharesPerEntry)
                {
                    errors.Add($"Troppe quote: al massimo {Limits.MaxSharesPerEntry} per movimento.");
                    break;
                }
                var name = p.Name.Trim();
                if (name.Length == 0 || name.Length > MemberService.MaxNameLength || !Limits.IsCleanText(name))
                    errors.Add($"Nome non valido nelle quote: \"{Clip(name)}\".");
                else if (p.Value.ValueKind != JsonValueKind.Number || !p.Value.TryGetDecimal(out var dec))
                    errors.Add($"Quota di {name} non numerica.");
                else if (!Money.TryToCents(dec, out var cents) || cents > Limits.MaxAmountCents)
                    errors.Add($"Quota di {name} non valida: {Clip(p.Value.GetRawText())}.");
                else if (cents < 0)
                    errors.Add($"La quota di {name} non può essere negativa.");
                else if (!seen.Add(name))
                    errors.Add($"{name} compare più volte nelle quote.");
                else
                    shares.Add((name, cents));
            }
        }

        if (errors.Count == 0)
        {
            var sum = 0L;
            foreach (var s in shares) sum = checked(sum + s.Cents);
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

    /// <summary>Accorcia i valori ripetuti nei messaggi d'errore.</summary>
    private static string? Clip(string? s) => s is { Length: > 60 } ? s[..60] + "…" : s;
}
