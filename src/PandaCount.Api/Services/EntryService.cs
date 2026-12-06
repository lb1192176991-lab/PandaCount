using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>Filtri comuni a elenco movimenti ed export.</summary>
public sealed class EntryFilter
{
    /// <summary>Testo cercato in descrizione e categoria (senza distinzione maiuscole/minuscole).</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "q")]
    public string? Q { get; set; }

    /// <summary>Movimenti in cui il membro è pagante o ha una quota.</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "memberId")]
    public Guid? MemberId { get; set; }

    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "from")]
    public DateOnly? From { get; set; }
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "to")]
    public DateOnly? To { get; set; }
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "category")]
    public string? Category { get; set; }
    /// <summary>Tipo di movimento: expense, transfer o income.</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "type")]
    public string? Type { get; set; }
    /// <summary>Include i movimenti cancellati (default false).</summary>
    [Microsoft.AspNetCore.Mvc.FromQuery(Name = "includeDeleted")]
    public bool? IncludeDeleted { get; set; }
}

public sealed class EntryService(PandaCountDbContext db, AuditWriter audit, GroupContext group, TimeProvider time)
{
    public const int MaxPageSize = 500;

    public IQueryable<Entry> Query(EntryFilter f) =>
        Filtered(f)
            .Include(e => e.PaidBy)
            .Include(e => e.Shares).ThenInclude(s => s.Member)
            .OrderByDescending(e => e.Date).ThenByDescending(e => e.CreatedAt).ThenBy(e => e.Id);

    /// <summary>
    /// Totale delle spese (tipo expense, non cancellate) per mese, con gli stessi filtri dell'elenco:
    /// l'elenco è paginato e i totali calcolati sul client da una pagina sola sarebbero parziali.
    /// </summary>
    public async Task<IReadOnlyList<MonthlyTotalDto>> MonthlyTotalsAsync(EntryFilter f, CancellationToken ct)
    {
        var rows = await Filtered(f)
            .Where(e => e.DeletedAt == null && e.Type == EntryType.Expense)
            .GroupBy(e => new { e.Date.Year, e.Date.Month })
            .Select(g => new { g.Key.Year, g.Key.Month, Total = g.Sum(e => e.TotalCents), Count = g.Count() })
            .ToListAsync(ct);
        return rows
            .OrderByDescending(r => r.Year).ThenByDescending(r => r.Month)
            .Select(r => new MonthlyTotalDto($"{r.Year:D4}-{r.Month:D2}", r.Total, r.Count))
            .ToList();
    }

    private IQueryable<Entry> Filtered(EntryFilter f)
    {
        var filterErrors = new ValidationErrors();
        if (!Limits.IsCleanText(f.Q)) filterErrors.Add("q", "Il testo cercato contiene caratteri non ammessi.");
        if (!Limits.IsCleanText(f.Category)) filterErrors.Add("category", "La categoria contiene caratteri non ammessi.");
        filterErrors.ThrowIfAny();

        var q = db.Entries.AsNoTracking().Where(e => e.GroupId == group.GroupId);

        if (f.IncludeDeleted != true) q = q.Where(e => e.DeletedAt == null);
        if (f.From is { } from) q = q.Where(e => e.Date >= from);
        if (f.To is { } to) q = q.Where(e => e.Date <= to);
        if (!string.IsNullOrWhiteSpace(f.Category)) q = q.Where(e => e.Category == f.Category);
        if (QueryEnums.Parse<EntryType>(f.Type, "type") is { } type) q = q.Where(e => e.Type == type);
        if (f.MemberId is { } mid) q = q.Where(e => e.PaidById == mid || e.Shares.Any(s => s.MemberId == mid));
        if (!string.IsNullOrWhiteSpace(f.Q))
        {
            var pattern = "%" + EscapeLike(f.Q.Trim()) + "%";
            q = q.Where(e => EF.Functions.ILike(e.Description, pattern, "\\")
                             || (e.Category != null && EF.Functions.ILike(e.Category, pattern, "\\")));
        }

        return q;
    }

    public async Task<PagedResult<EntryDto>> ListAsync(EntryFilter f, int page, int pageSize, CancellationToken ct)
    {
        (page, pageSize) = Paging.Clamp(page, pageSize, MaxPageSize);
        var q = Query(f);
        var total = await q.CountAsync(ct);
        var items = await q.Skip((page - 1) * pageSize).Take(pageSize).AsSplitQuery().ToListAsync(ct);
        return new PagedResult<EntryDto>(items.Select(e => Mapping.ToDto(e)).ToList(), page, pageSize, total);
    }

    public async Task<EntryDto> GetAsync(Guid id, CancellationToken ct) =>
        Mapping.ToDto(await LoadAsync(id, tracking: false, ct));

    public async Task<EntryDto> CreateAsync(EntryRequest req, CancellationToken ct)
    {
        var members = await LoadMembersAsync(ct);
        var shares = ValidateAndComputeShares(req, members);
        var now = time.GetUtcNow();
        var entry = new Entry
        {
            Id = Guid.CreateVersion7(),
            GroupId = group.GroupId,
            CreatedAt = now,
            UpdatedAt = now,
        };
        Apply(entry, req, shares, members);
        db.Entries.Add(entry);
        var dto = Mapping.ToDto(entry, members);
        audit.Add(AuditAction.Created, AuditEntityType.Entry, entry.Id.ToString(), null, dto);
        await db.SaveChangesAsync(ct);
        return dto;
    }

    public async Task<EntryDto> UpdateAsync(Guid id, EntryRequest req, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        if (entry.DeletedAt is not null)
            throw ApiProblemException.Conflict("Il movimento è stato eliminato: ripristinalo prima di modificarlo.");
        var members = await LoadMembersAsync(ct);
        var shares = ValidateAndComputeShares(req, members);
        var before = Mapping.ToDto(entry, members);

        Apply(entry, req, shares, members);
        entry.UpdatedAt = time.GetUtcNow();
        var after = Mapping.ToDto(entry, members);
        audit.Add(AuditAction.Updated, AuditEntityType.Entry, entry.Id.ToString(), before, after);
        await db.SaveChangesAsync(ct);
        return after;
    }

    public async Task DeleteAsync(Guid id, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        if (entry.DeletedAt is not null) return; // già cancellato: idempotente, nessun nuovo evento
        var before = Mapping.ToDto(entry);
        entry.DeletedAt = time.GetUtcNow();
        entry.UpdatedAt = entry.DeletedAt.Value;
        audit.Add(AuditAction.Deleted, AuditEntityType.Entry, entry.Id.ToString(), before, Mapping.ToDto(entry));
        await db.SaveChangesAsync(ct);
    }

    public async Task<EntryDto> RestoreAsync(Guid id, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        if (entry.DeletedAt is null)
            throw ApiProblemException.Conflict("Il movimento non è stato eliminato.");
        var before = Mapping.ToDto(entry);
        entry.DeletedAt = null;
        entry.UpdatedAt = time.GetUtcNow();
        var after = Mapping.ToDto(entry);
        audit.Add(AuditAction.Restored, AuditEntityType.Entry, entry.Id.ToString(), before, after);
        await db.SaveChangesAsync(ct);
        return after;
    }

    public async Task<IReadOnlyList<AuditEventDto>> HistoryAsync(Guid id, CancellationToken ct)
    {
        if (!await db.Entries.AnyAsync(e => e.Id == id && e.GroupId == group.GroupId, ct))
            throw ApiProblemException.NotFound("Movimento");
        var key = id.ToString();
        var events = await db.AuditEvents.AsNoTracking()
            .Where(a => a.GroupId == group.GroupId && a.EntityType == AuditEntityType.Entry && a.EntityId == key)
            .OrderBy(a => a.Id)
            .ToListAsync(ct);
        return events.Select(AuditWriter.ToDto).ToList();
    }

    public async Task<IReadOnlyList<string>> CategoriesAsync(CancellationToken ct) =>
        await db.Entries.AsNoTracking()
            .Where(e => e.GroupId == group.GroupId && e.Category != null && e.Category != "")
            .Select(e => e.Category!)
            .Distinct()
            .OrderBy(c => c)
            .ToListAsync(ct);

    private async Task<Entry> LoadAsync(Guid id, bool tracking, CancellationToken ct)
    {
        IQueryable<Entry> q = db.Entries
            .Include(e => e.PaidBy)
            .Include(e => e.Shares).ThenInclude(s => s.Member);
        if (!tracking) q = q.AsNoTracking();
        return await q.FirstOrDefaultAsync(e => e.Id == id && e.GroupId == group.GroupId, ct)
               ?? throw ApiProblemException.NotFound("Movimento");
    }

    private Task<Dictionary<Guid, Member>> LoadMembersAsync(CancellationToken ct) =>
        db.Members.Where(m => m.GroupId == group.GroupId).ToDictionaryAsync(m => m.Id, ct);

    private static void Apply(Entry entry, EntryRequest req, IReadOnlyList<(Guid MemberId, long Amount)> shares,
        IReadOnlyDictionary<Guid, Member> members)
    {
        entry.Date = req.Date;
        entry.Type = req.Type;
        entry.Description = req.Description.Trim();
        entry.Category = string.IsNullOrWhiteSpace(req.Category) ? null : req.Category.Trim();
        entry.PaidById = req.PaidById;
        // Anche la navigazione: altrimenti risposta e snapshot "after" avrebbero l'id nuovo con il nome vecchio.
        entry.PaidBy = members[req.PaidById];
        entry.TotalCents = req.TotalCents;

        // Aggiorna le quote sul posto (la chiave è entry_id + member_id).
        var wanted = shares.ToDictionary(s => s.MemberId, s => s.Amount);
        foreach (var existing in entry.Shares.ToList())
        {
            if (wanted.Remove(existing.MemberId, out var amount))
            {
                existing.AmountCents = amount;
                existing.Member = members[existing.MemberId];
            }
            else entry.Shares.Remove(existing);
        }
        foreach (var (memberId, amount) in shares.Where(s => wanted.ContainsKey(s.MemberId)))
            entry.Shares.Add(new EntryShare { EntryId = entry.Id, MemberId = memberId, Member = members[memberId], AmountCents = amount });
        // Mantiene l'ordine deterministico anche negli snapshot.
        var order = shares.Select((s, i) => (s.MemberId, i)).ToDictionary(x => x.MemberId, x => x.i);
        entry.Shares.Sort((a, b) => order[a.MemberId].CompareTo(order[b.MemberId]));
    }

    /// <summary>
    /// Valida la richiesta e restituisce gli importi delle quote (in centesimi) da salvare.
    /// Le quote a zero non vengono salvate.
    /// </summary>
    public static IReadOnlyList<(Guid MemberId, long Amount)> ValidateAndComputeShares(
        EntryRequest req, IReadOnlyDictionary<Guid, Member> members)
    {
        var errors = new ValidationErrors();
        if (!Enum.IsDefined(req.Type))
            errors.Add(nameof(req.Type), "Tipo di movimento non valido: usa expense, transfer o income.");
        if (string.IsNullOrWhiteSpace(req.Description))
            errors.Add(nameof(req.Description), "La descrizione è obbligatoria.");
        else if (req.Description.Trim().Length > 500)
            errors.Add(nameof(req.Description), "La descrizione può avere al massimo 500 caratteri.");
        else if (!Limits.IsCleanText(req.Description))
            errors.Add(nameof(req.Description), "La descrizione contiene caratteri non ammessi.");
        if (req.Category is { Length: > 100 })
            errors.Add(nameof(req.Category), "La categoria può avere al massimo 100 caratteri.");
        else if (!Limits.IsCleanText(req.Category))
            errors.Add(nameof(req.Category), "La categoria contiene caratteri non ammessi.");
        if (req.Date == default)
            errors.Add(nameof(req.Date), "La data è obbligatoria.");
        if (!members.ContainsKey(req.PaidById))
            errors.Add(nameof(req.PaidById), "Il pagante non è un membro del gruppo.");
        if (req.TotalCents < 0)
            errors.Add(nameof(req.TotalCents), "Il totale non può essere negativo.");
        else if (req.TotalCents > Limits.MaxAmountCents)
            errors.Add(nameof(req.TotalCents), $"Il totale non può superare {Money.Format(Limits.MaxAmountCents)}.");
        if (!Enum.IsDefined(req.SplitMode))
            errors.Add(nameof(req.SplitMode), "Modalità di divisione non valida: usa exact, equal o weights.");

        var shares = req.Shares ?? [];
        if (shares.Count > Limits.MaxSharesPerEntry)
        {
            errors.Add(nameof(req.Shares), $"Al massimo {Limits.MaxSharesPerEntry} quote per movimento.");
            errors.ThrowIfAny();
        }
        if (shares.Count == 0 && req.TotalCents > 0)
            errors.Add(nameof(req.Shares), "Indica almeno un membro tra cui dividere il totale.");
        if (shares.Select(s => s.MemberId).Distinct().Count() != shares.Count)
            errors.Add(nameof(req.Shares), "Lo stesso membro compare più volte nelle quote.");
        foreach (var s in shares.Where(s => !members.ContainsKey(s.MemberId)))
            errors.Add(nameof(req.Shares), $"Il membro {s.MemberId} non fa parte del gruppo.");
        errors.ThrowIfAny();

        // Ordine deterministico per distribuire i centesimi di resto: nome (ordinale), poi id.
        var ordered = SplitCalculator.OrderForRemainder(shares, s => members[s.MemberId].Name, s => s.MemberId).ToList();

        long[] amounts;
        switch (req.SplitMode)
        {
            case SplitMode.Equal:
                amounts = ordered.Count == 0 ? [] : SplitCalculator.Equal(req.TotalCents, ordered.Count);
                break;
            case SplitMode.Weights:
                if (ordered.Any(s => s.Weight is null or <= 0 or > Limits.MaxWeight))
                    errors.Add(nameof(req.Shares), $"Con la divisione per quote ogni membro deve avere un peso intero tra 1 e {Limits.MaxWeight}.");
                errors.ThrowIfAny();
                amounts = ordered.Count == 0 ? [] : SplitCalculator.Weighted(req.TotalCents, ordered.Select(s => s.Weight!.Value).ToList());
                break;
            default:
                if (ordered.Any(s => s.AmountCents is null))
                    errors.Add(nameof(req.Shares), "Con gli importi esatti ogni quota deve avere un importo.");
                else if (ordered.Any(s => s.AmountCents < 0))
                    errors.Add(nameof(req.Shares), "Le quote non possono essere negative.");
                else if (ordered.Any(s => s.AmountCents > Limits.MaxAmountCents))
                    errors.Add(nameof(req.Shares), $"Una quota non può superare {Money.Format(Limits.MaxAmountCents)}.");
                errors.ThrowIfAny();
                amounts = ordered.Select(s => s.AmountCents!.Value).ToArray();
                var sum = 0L;
                foreach (var a in amounts) sum = checked(sum + a);
                if (sum != req.TotalCents)
                    errors.Add(nameof(req.Shares),
                        $"La somma delle quote ({Money.Format(sum)}) è diversa dal totale ({Money.Format(req.TotalCents)}).");
                errors.ThrowIfAny();
                break;
        }

        return ordered.Select((s, i) => (s.MemberId, amounts[i])).Where(x => x.Item2 > 0).ToList();
    }

    private static string EscapeLike(string s) =>
        s.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
}
