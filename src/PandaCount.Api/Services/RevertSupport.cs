using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>Riepilogo di un annullamento (per evento o a una data), restituito come <see cref="RevertResultDto"/>.</summary>
internal sealed class RevertOutcome
{
    public int EntriesRestored { get; set; }
    public int EntriesDeleted { get; set; }
    public int MembersRestored { get; set; }
    public int MembersDeleted { get; set; }
    public int MembersArchived { get; set; }
    public bool GroupRestored { get; set; }
    public List<RevertSkippedDto> Skipped { get; } = [];
    public List<AuditEvent> Events { get; } = [];

    public bool Changed =>
        EntriesRestored + EntriesDeleted + MembersRestored + MembersDeleted + MembersArchived > 0 || GroupRestored;

    public void Skip(AuditEntityType type, string id, string label, string reason) =>
        Skipped.Add(new RevertSkippedDto(type, id, label, reason));

    public RevertResultDto ToDto(bool dryRun) => new(
        dryRun, EntriesRestored, EntriesDeleted, MembersRestored, MembersDeleted, MembersArchived, GroupRestored, Skipped,
        dryRun ? [] : Events.Select(e => e.Id).ToList());
}

/// <summary>Passi comuni all'annullamento per evento (<see cref="RevertService"/>) e a una data (<see cref="RevertToDateService"/>).</summary>
internal static class RevertSupport
{
    public static async Task EnsureGroupAsync(PandaCountDbContext db, Guid groupId, CancellationToken ct)
    {
        if (!await db.Groups.AnyAsync(g => g.Id == groupId, ct)) throw ApiProblemException.NotFound("Gruppo");
    }

    /// <summary>Tutti i membri del gruppo (anche archiviati), tracciati, per id.</summary>
    public static Task<Dictionary<Guid, Member>> LoadMembersAsync(PandaCountDbContext db, Guid groupId, CancellationToken ct) =>
        db.Members.IgnoreQueryFilters().Where(m => m.GroupId == groupId).ToDictionaryAsync(m => m.Id, ct);

    /// <summary>Un movimento in valuta estera non può avere come valuta originale quella (attuale) del gruppo.</summary>
    public static async Task<string?> CurrencyClashAsync(PandaCountDbContext db, Guid groupId, EntryDto snapshot, CancellationToken ct)
    {
        if (snapshot.OriginalCurrency is null) return null;
        var currency = await db.Groups.AsNoTracking().Where(g => g.Id == groupId).Select(g => g.Currency).FirstAsync(ct);
        return snapshot.OriginalCurrency == currency
            ? $"Quella versione era in {currency} come valuta estera, ma ora {currency} è la valuta del gruppo."
            : null;
    }

    public static Member NewMember(Guid groupId, MemberSnapshot snapshot, DateTimeOffset now) => new()
    {
        Id = snapshot.Id,
        GroupId = groupId,
        Name = snapshot.Name,
        ArchivedAt = snapshot.IsArchived ? now : null,
        CreatedAt = snapshot.CreatedAt,
        Iban = snapshot.Payment?.Iban,
        PaypalMe = snapshot.Payment?.PaypalMe,
        PaymentNote = snapshot.Payment?.Note,
    };

    /// <summary>Nome, archiviazione e dati di pagamento dello snapshot (quelli vecchi non hanno i dati di pagamento: restano).</summary>
    public static void ApplyMemberSnapshot(Member member, MemberSnapshot snapshot, DateTimeOffset now)
    {
        member.Name = snapshot.Name;
        member.ArchivedAt = snapshot.IsArchived ? member.ArchivedAt ?? now : null;
        if (snapshot.Payment is { } payment)
        {
            member.Iban = payment.Iban;
            member.PaypalMe = payment.PaypalMe;
            member.PaymentNote = payment.Note;
        }
    }

    public static List<string> MissingMembers(EntryDto snapshot, IReadOnlyDictionary<Guid, Member> members)
    {
        var missing = new List<string>();
        if (!members.ContainsKey(snapshot.PaidById)) missing.Add(snapshot.PaidByName);
        missing.AddRange(snapshot.Shares.Where(s => !members.ContainsKey(s.MemberId)).Select(s => s.MemberName));
        return missing.Distinct(StringComparer.Ordinal).ToList();
    }

    public static string MissingText(List<string> names) =>
        names.Count == 1
            ? $"«{names[0]}» non fa più parte del gruppo."
            : string.Join(", ", names.Select(n => $"«{n}»")) + " non fanno più parte del gruppo.";

    /// <summary>
    /// Riapplica lo snapshot al movimento: contenuto, quote (con gli importi originali) e stato eliminato/attivo.
    /// La versione cresce di 1. False se il movimento è già così (non cambia nulla).
    /// Il confronto è sui campi, mai sul testo dello snapshot (quelli vecchi non hanno versione né valuta).
    /// </summary>
    public static bool ApplyEntrySnapshot(Entry entry, EntryDto snapshot, IReadOnlyDictionary<Guid, Member> members, DateTimeOffset now)
    {
        var category = string.IsNullOrWhiteSpace(snapshot.Category) ? null : snapshot.Category;
        var rate = Money.NormalizeRate(snapshot.ExchangeRate);
        var wanted = snapshot.Shares.ToDictionary(s => s.MemberId);
        var same = entry.Date == snapshot.Date
                   && entry.Type == snapshot.Type
                   && entry.Description == snapshot.Description
                   && entry.Category == category
                   && entry.PaidById == snapshot.PaidById
                   && entry.TotalCents == snapshot.TotalCents
                   && entry.OriginalCurrency == snapshot.OriginalCurrency
                   && entry.OriginalTotalCents == snapshot.OriginalTotalCents
                   && entry.ExchangeRate == rate
                   && (entry.DeletedAt is null) == (snapshot.DeletedAt is null)
                   && entry.Shares.Count == wanted.Count
                   && entry.Shares.All(s => wanted.TryGetValue(s.MemberId, out var w)
                                            && w.AmountCents == s.AmountCents && w.OriginalAmountCents == s.OriginalAmountCents);
        if (same) return false;

        entry.Date = snapshot.Date;
        entry.Type = snapshot.Type;
        entry.Description = snapshot.Description;
        entry.Category = category;
        entry.PaidById = snapshot.PaidById;
        entry.PaidBy = members[snapshot.PaidById];
        entry.TotalCents = snapshot.TotalCents;
        entry.OriginalCurrency = snapshot.OriginalCurrency;
        entry.OriginalTotalCents = snapshot.OriginalTotalCents;
        entry.ExchangeRate = rate;
        entry.DeletedAt = snapshot.DeletedAt is null ? null : entry.DeletedAt ?? now;

        // Quote aggiornate sul posto (la chiave è entry_id + member_id), nell'ordine dello snapshot.
        foreach (var existing in entry.Shares.ToList())
        {
            if (wanted.Remove(existing.MemberId, out var share))
            {
                existing.AmountCents = share.AmountCents;
                existing.OriginalAmountCents = share.OriginalAmountCents;
            }
            else entry.Shares.Remove(existing);
        }
        foreach (var share in snapshot.Shares.Where(s => wanted.ContainsKey(s.MemberId)))
            entry.Shares.Add(new EntryShare
            {
                EntryId = entry.Id,
                MemberId = share.MemberId,
                Member = members[share.MemberId],
                AmountCents = share.AmountCents,
                OriginalAmountCents = share.OriginalAmountCents,
            });
        var order = snapshot.Shares.Select((s, i) => (s.MemberId, i)).ToDictionary(x => x.MemberId, x => x.i);
        entry.Shares.Sort((a, b) => order[a.MemberId].CompareTo(order[b.MemberId]));

        entry.UpdatedAt = now;
        entry.Version++;
        return true;
    }
}
