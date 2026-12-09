using System.Security.Cryptography;
using System.Text.Json;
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
        (page, pageSize) = Paging.Clamp(page, pageSize, Paging.MaxPageSize);
        var q = Query(f);
        var total = await q.CountAsync(ct);
        var items = await q.Skip((page - 1) * pageSize).Take(pageSize).AsSplitQuery().ToListAsync(ct);
        return new PagedResult<EntryDto>(items.Select(e => Mapping.ToDto(e)).ToList(), page, pageSize, total);
    }

    public async Task<EntryDto> GetAsync(Guid id, CancellationToken ct) =>
        Mapping.ToDto(await LoadAsync(id, tracking: false, ct));

    /// <summary>Movimento creato; <c>Replayed</c>: era già stato creato da una richiesta con la stessa chiave di idempotenza.</summary>
    public sealed record CreateResult(EntryDto Entry, bool Replayed);

    /// <summary>
    /// Crea un movimento. Con <paramref name="idempotencyKey"/> (header <c>Idempotency-Key</c>) la stessa richiesta
    /// ripetuta non crea un doppione: se nel gruppo c'è già un movimento creato con quella chiave e con gli stessi
    /// dati, la risposta è quel movimento com'è adesso (anche se nel frattempo è stato modificato o eliminato). La
    /// chiave si controlla prima della validazione: membri eliminati o valuta del gruppo cambiata dopo il primo
    /// invio non trasformano in un errore una richiesta già eseguita. Con dati diversi: 422 <c>idempotency_key_reused</c>.
    /// </summary>
    public async Task<CreateResult> CreateAsync(EntryRequest req, Guid? idempotencyKey, CancellationToken ct)
    {
        var hash = idempotencyKey is null ? null : RequestHash(req);
        if (idempotencyKey is { } key && await ReplayAsync(key, hash!, ct) is { } replayed)
            return new CreateResult(replayed, true);

        var members = await LoadMembersAsync(ct);
        var computed = ValidateAndCompute(req, members, await GroupCurrencyAsync(ct));
        // Al microsecondo, come lo salva Postgres: la risposta di una ripetizione (letta dal database) è identica alla prima.
        var now = time.GetUtcNow();
        now = now.AddTicks(-(now.Ticks % TimeSpan.TicksPerMicrosecond));
        var entry = new Entry
        {
            Id = Guid.CreateVersion7(),
            GroupId = group.GroupId,
            IdempotencyKey = idempotencyKey,
            IdempotencyHash = hash,
            CreatedAt = now,
            UpdatedAt = now,
        };
        Apply(entry, req, computed, members);
        db.Entries.Add(entry);
        var dto = Mapping.ToDto(entry, members);
        audit.Add(AuditAction.Created, AuditEntityType.Entry, entry.Id.ToString(), null, dto);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException ex) when (idempotencyKey is not null && PostgresErrors.IsUniqueViolation(ex))
        {
            // Due richieste con la stessa chiave nello stesso istante: l'indice unico ne ha fatta passare una sola.
            db.ChangeTracker.Clear();
            if (await ReplayAsync(idempotencyKey.Value, hash!, ct) is { } winner) return new CreateResult(winner, true);
            throw;
        }
        return new CreateResult(dto, false);
    }

    /// <summary>
    /// Movimento già creato nel gruppo con questa chiave di idempotenza, o null se non c'è. Se la richiesta di
    /// allora aveva dati diversi: 422 con l'id e la versione del movimento.
    /// </summary>
    private async Task<EntryDto?> ReplayAsync(Guid key, byte[] hash, CancellationToken ct)
    {
        var existing = await db.Entries.AsNoTracking()
            .Include(e => e.PaidBy)
            .Include(e => e.Shares).ThenInclude(s => s.Member)
            .FirstOrDefaultAsync(e => e.GroupId == group.GroupId && e.IdempotencyKey == key, ct);
        if (existing is null) return null;
        if (existing.IdempotencyHash is null || !CryptographicOperations.FixedTimeEquals(existing.IdempotencyHash, hash))
            throw new ApiProblemException(
                StatusCodes.Status422UnprocessableEntity,
                "Questa chiave di idempotenza è già stata usata per un movimento con dati diversi.",
                code: ProblemCodes.IdempotencyKeyReused,
                extensions: new Dictionary<string, object?>
                {
                    [ProblemCodes.EntryIdExtension] = existing.Id,
                    [ProblemCodes.CurrentVersionExtension] = existing.Version,
                });
        return Mapping.ToDto(existing);
    }

    private static readonly JsonSerializerOptions HashJson = new(JsonSerializerDefaults.Web);

    /// <summary>
    /// Hash SHA-256 dei dati della richiesta di creazione, così come sono arrivati (cambio senza zeri finali, senza
    /// <c>ExpectedVersion</c>, che in creazione non conta): due invii dello stesso corpo hanno lo stesso hash.
    /// </summary>
    public static byte[] RequestHash(EntryRequest req)
    {
        var canonical = req with { ExpectedVersion = null, ExchangeRate = Money.NormalizeRate(req.ExchangeRate) };
        return SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(canonical, HashJson));
    }

    public async Task<EntryDto> UpdateAsync(Guid id, EntryRequest req, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        CheckExpectedVersion(entry, req.ExpectedVersion);
        if (entry.DeletedAt is not null)
            throw ApiProblemException.Conflict("Il movimento è stato eliminato: ripristinalo prima di modificarlo.");
        var members = await LoadMembersAsync(ct);
        var computed = ValidateAndCompute(req, members, await GroupCurrencyAsync(ct));
        var before = Mapping.ToDto(entry, members);

        Apply(entry, req, computed, members);
        entry.UpdatedAt = time.GetUtcNow();
        entry.Version++;
        var after = Mapping.ToDto(entry, members);
        audit.Add(AuditAction.Updated, AuditEntityType.Entry, entry.Id.ToString(), before, after);
        await db.SaveChangesAsync(ct);
        return after;
    }

    public async Task DeleteAsync(Guid id, int? expectedVersion, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        CheckExpectedVersion(entry, expectedVersion);
        if (entry.DeletedAt is not null) return; // già cancellato: idempotente, nessun nuovo evento
        var before = Mapping.ToDto(entry);
        entry.SoftDelete(time.GetUtcNow());
        audit.Add(AuditAction.Deleted, AuditEntityType.Entry, entry.Id.ToString(), before, Mapping.ToDto(entry));
        await db.SaveChangesAsync(ct);
    }

    public async Task<EntryDto> RestoreAsync(Guid id, CancellationToken ct)
    {
        var entry = await LoadAsync(id, tracking: true, ct);
        if (entry.DeletedAt is null)
            throw ApiProblemException.Conflict("Il movimento non è stato eliminato.");
        var before = Mapping.ToDto(entry);
        entry.Restore(time.GetUtcNow());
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
        return events.Select(Mapping.ToDto).ToList();
    }

    public async Task<IReadOnlyList<string>> CategoriesAsync(CancellationToken ct) =>
        await db.Entries.AsNoTracking()
            .Where(e => e.GroupId == group.GroupId && e.Category != null && e.Category != "")
            .Select(e => e.Category!)
            .Distinct()
            .OrderBy(c => c)
            .ToListAsync(ct);

    /// <summary>
    /// Valute originali già usate nei movimenti del gruppo, ognuna con il cambio del movimento modificato più di
    /// recente (per precompilare il form); la più recente per prima.
    /// </summary>
    public async Task<IReadOnlyList<EntryCurrencyDto>> CurrenciesAsync(CancellationToken ct)
    {
        var used = db.Entries.AsNoTracking().Where(e => e.GroupId == group.GroupId && e.OriginalCurrency != null);
        var rows = await used
            .Where(e => !used.Any(o => o.OriginalCurrency == e.OriginalCurrency
                                       && (o.UpdatedAt > e.UpdatedAt || (o.UpdatedAt == e.UpdatedAt && o.Id > e.Id))))
            .OrderByDescending(e => e.UpdatedAt).ThenByDescending(e => e.Id)
            .Select(e => new { e.OriginalCurrency, e.ExchangeRate })
            .ToListAsync(ct);
        return rows.Select(r => new EntryCurrencyDto(r.OriginalCurrency!, Money.NormalizeRate(r.ExchangeRate!.Value))).ToList();
    }

    /// <summary>Concorrenza ottimistica: se il client dice quale versione ha letto, deve essere ancora quella.</summary>
    private static void CheckExpectedVersion(Entry entry, int? expectedVersion)
    {
        if (expectedVersion is { } expected && expected != entry.Version)
            throw ApiProblemException.EntryConflict(entry.Version);
    }

    private Task<string> GroupCurrencyAsync(CancellationToken ct) =>
        db.Groups.AsNoTracking().Where(g => g.Id == group.GroupId).Select(g => g.Currency).FirstAsync(ct);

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

    private static void Apply(Entry entry, EntryRequest req, ComputedEntry computed, IReadOnlyDictionary<Guid, Member> members)
    {
        entry.Date = req.Date;
        entry.Type = req.Type;
        entry.Description = req.Description.Trim();
        entry.Category = string.IsNullOrWhiteSpace(req.Category) ? null : req.Category.Trim();
        entry.PaidById = req.PaidById;
        // Anche la navigazione: altrimenti risposta e snapshot "after" avrebbero l'id nuovo con il nome vecchio.
        entry.PaidBy = members[req.PaidById];
        entry.TotalCents = computed.TotalCents;
        entry.OriginalCurrency = computed.OriginalCurrency;
        entry.OriginalTotalCents = computed.OriginalTotalCents;
        entry.ExchangeRate = computed.ExchangeRate;

        // Aggiorna le quote sul posto (la chiave è entry_id + member_id).
        var shares = computed.Shares;
        var wanted = shares.ToDictionary(s => s.MemberId);
        foreach (var existing in entry.Shares.ToList())
        {
            if (wanted.Remove(existing.MemberId, out var share))
            {
                existing.AmountCents = share.Amount;
                existing.OriginalAmountCents = share.OriginalAmount;
                existing.Member = members[existing.MemberId];
            }
            else entry.Shares.Remove(existing);
        }
        foreach (var share in shares.Where(s => wanted.ContainsKey(s.MemberId)))
            entry.Shares.Add(new EntryShare
            {
                EntryId = entry.Id,
                MemberId = share.MemberId,
                Member = members[share.MemberId],
                AmountCents = share.Amount,
                OriginalAmountCents = share.OriginalAmount,
            });
        // Mantiene l'ordine deterministico anche negli snapshot.
        var order = shares.Select((s, i) => (s.MemberId, i)).ToDictionary(x => x.MemberId, x => x.i);
        entry.Shares.Sort((a, b) => order[a.MemberId].CompareTo(order[b.MemberId]));
    }

    /// <summary>Quota calcolata: importo nella valuta del gruppo e, per i movimenti in valuta estera, nella valuta originale.</summary>
    public sealed record ComputedShare(Guid MemberId, long Amount, long? OriginalAmount);

    /// <summary>Importi da salvare: totale e quote nella valuta del gruppo, più i dati della valuta originale se usata.</summary>
    public sealed record ComputedEntry(
        long TotalCents, string? OriginalCurrency, long? OriginalTotalCents, decimal? ExchangeRate, IReadOnlyList<ComputedShare> Shares);

    /// <summary>
    /// Valida la richiesta e restituisce totale e quote (in centesimi) da salvare. Le quote a zero non vengono salvate.
    /// <para>
    /// Movimento in valuta estera (<c>OriginalCurrency</c> + <c>ExchangeRate</c>): il totale della richiesta e le quote
    /// sono nella valuta originale. Il totale nella valuta del gruppo è <c>round(originale × cambio)</c>; le quote si
    /// calcolano prima nella valuta originale con la modalità scelta e poi si convertono in proporzione
    /// (<see cref="SplitCalculator.Proportional"/>), così la loro somma è esattamente il totale convertito.
    /// </para>
    /// </summary>
    public static ComputedEntry ValidateAndCompute(EntryRequest req, IReadOnlyDictionary<Guid, Member> members, string groupCurrency)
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

        // Valuta originale e cambio: insieme o nessuno dei due.
        var currency = string.IsNullOrWhiteSpace(req.OriginalCurrency) ? null : req.OriginalCurrency.Trim().ToUpperInvariant();
        var rate = req.ExchangeRate;
        var foreign = currency is not null || rate is not null;
        if (currency is null && rate is not null)
            errors.Add(nameof(req.OriginalCurrency), "Con il cambio va indicata anche la valuta originale.");
        else if (currency is not null && (currency.Length != 3 || !currency.All(char.IsAsciiLetterUpper)))
            errors.Add(nameof(req.OriginalCurrency), "La valuta deve essere un codice ISO 4217 di tre lettere (es. USD).");
        else if (currency is not null && currency == groupCurrency)
            errors.Add(nameof(req.OriginalCurrency), $"La valuta originale è la valuta del gruppo ({groupCurrency}): lascia vuoti valuta e cambio.");
        if (currency is not null && rate is null)
            errors.Add(nameof(req.ExchangeRate), "Con la valuta originale va indicato anche il cambio.");
        else if (rate is <= 0)
            errors.Add(nameof(req.ExchangeRate), "Il cambio deve essere maggiore di zero.");
        else if (rate > Limits.MaxExchangeRate)
            errors.Add(nameof(req.ExchangeRate), $"Il cambio non può superare {Limits.MaxExchangeRate}.");
        else if (rate is { } r && decimal.Round(r, Limits.ExchangeRateDecimals) != r)
            errors.Add(nameof(req.ExchangeRate), $"Il cambio può avere al massimo {Limits.ExchangeRateDecimals} decimali.");

        // Nei messaggi gli importi della richiesta hanno la valuta in cui sono espressi.
        var inputCurrency = foreign ? currency ?? "" : null;
        string Fmt(long cents) => inputCurrency is null ? Money.Format(cents) : Money.Format(cents, inputCurrency).TrimEnd();

        if (req.TotalCents < 0)
            errors.Add(nameof(req.TotalCents), "Il totale non può essere negativo.");
        else if (req.TotalCents > Limits.MaxAmountCents)
            errors.Add(nameof(req.TotalCents), $"Il totale non può superare {Fmt(Limits.MaxAmountCents)}.");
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

        // Importi nella valuta della richiesta (quella originale per i movimenti in valuta estera).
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
                    errors.Add(nameof(req.Shares), $"Una quota non può superare {Fmt(Limits.MaxAmountCents)}.");
                errors.ThrowIfAny();
                amounts = ordered.Select(s => s.AmountCents!.Value).ToArray();
                var sum = 0L;
                foreach (var a in amounts) sum = checked(sum + a);
                if (sum != req.TotalCents)
                    errors.Add(nameof(req.Shares),
                        $"La somma delle quote ({Fmt(sum)}) è diversa dal totale ({Fmt(req.TotalCents)}).");
                errors.ThrowIfAny();
                break;
        }

        if (!foreign)
            return new ComputedEntry(req.TotalCents, null, null, null,
                ordered.Select((s, i) => new ComputedShare(s.MemberId, amounts[i], null)).Where(x => x.Amount > 0).ToList());

        // Valuta estera: totale convertito con decimal (mai double), quote convertite in proporzione.
        var total = SplitCalculator.ConvertTotal(req.TotalCents, rate!.Value);
        if (total > Limits.MaxAmountCents)
        {
            errors.Add(nameof(req.TotalCents), $"Il totale convertito non può superare {Money.FormatPlain(Limits.MaxAmountCents)} {groupCurrency}.");
            errors.ThrowIfAny();
        }
        var converted = SplitCalculator.Proportional(total, amounts);
        // Resta ogni quota con un importo originale, anche se convertita vale zero: serve a riaprire il movimento com'era.
        return new ComputedEntry(total, currency, req.TotalCents, Money.NormalizeRate(rate.Value),
            ordered.Select((s, i) => new ComputedShare(s.MemberId, converted[i], amounts[i])).Where(x => x.OriginalAmount > 0).ToList());
    }

    private static string EscapeLike(string s) =>
        s.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
}
