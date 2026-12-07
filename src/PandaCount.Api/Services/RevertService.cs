using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Annullamento delle modifiche. Lo storico è append-only: annullare vuol dire fare una modifica nuova che
/// riapplica lo snapshot <c>before</c> di un evento, registrata con azione <c>reverted</c> e <c>revertsEventId</c>.
/// <para>
/// Lavora sempre su un gruppo indicato esplicitamente (IgnoreQueryFilters + filtro sul gruppo), così lo stesso
/// codice serve il token del gruppo e l'amministrazione. L'amministrazione non ha i vincoli dei nomi protetti
/// e può annullare anche le modifiche del gruppo.
/// </para>
/// </summary>
public sealed class RevertService(
    PandaCountDbContext db,
    AuditWriter audit,
    GroupContext group,
    MemberKeyService keys,
    TimeProvider time,
    ILogger<RevertService> logger)
{
    /// <summary>Annulla un evento del gruppo della richiesta (token del link).</summary>
    public Task<RevertResultDto> RevertAsync(long eventId, CancellationToken ct) =>
        RevertEventAsync(group.GroupId, eventId, admin: false, ct);

    /// <summary>Annulla un evento di un gruppo dall'amministrazione.</summary>
    public async Task<RevertResultDto> AdminRevertAsync(Guid groupId, long eventId, CancellationToken ct)
    {
        await RevertSupport.EnsureGroupAsync(db, groupId, ct);
        var result = await RevertEventAsync(groupId, eventId, admin: true, ct);
        logger.LogInformation("Amministrazione: annullato l'evento {EventId} del gruppo {GroupId}.", eventId, groupId);
        return result;
    }

    // --- Un evento ------------------------------------------------------------------------------

    private async Task<RevertResultDto> RevertEventAsync(Guid groupId, long eventId, bool admin, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        var ev = await db.AuditEvents.IgnoreQueryFilters().AsNoTracking()
                     .FirstOrDefaultAsync(a => a.Id == eventId && a.GroupId == groupId, ct)
                 ?? throw ApiProblemException.NotFound("Evento");
        var outcome = new RevertOutcome();
        var now = time.GetUtcNow();
        switch (ev.EntityType)
        {
            case AuditEntityType.Entry:
                await RevertEntryEventAsync(groupId, ev, outcome, now, ct);
                break;
            case AuditEntityType.Member when ev.Action is AuditAction.Created or AuditAction.Updated or AuditAction.Deleted or AuditAction.Reverted:
                await RevertMemberEventAsync(groupId, ev, admin, outcome, now, ct);
                break;
            case AuditEntityType.Import:
                await RevertImportAsync(groupId, ev, admin, outcome, now, ct);
                break;
            case AuditEntityType.Group when admin && ev.Action is AuditAction.Updated or AuditAction.Reverted:
                await RevertGroupEventAsync(groupId, ev, outcome, now, ct);
                break;
            default:
                throw NotRevertable();
        }

        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return outcome.ToDto(dryRun: false);
    }

    private async Task RevertEntryEventAsync(Guid groupId, AuditEvent ev, RevertOutcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        if (!Guid.TryParse(ev.EntityId, out var entryId)) throw NotRevertable();
        var entry = await db.Entries.IgnoreQueryFilters().Include(e => e.Shares)
                        .FirstOrDefaultAsync(e => e.Id == entryId && e.GroupId == groupId, ct)
                    ?? throw ApiProblemException.Conflict("Il movimento non esiste più.");
        var members = await RevertSupport.LoadMembersAsync(db, groupId, ct);
        var before = Mapping.ToDto(entry, members);

        // Senza "before" l'evento ha fatto nascere il movimento (creato o importato): tornare a prima = eliminarlo.
        var snapshot = AuditSnapshots.ParseEntry(ev.Before);
        if (snapshot is null)
        {
            if (ev.Before is not null) throw NotRevertable();
            if (entry.DeletedAt is not null) throw NothingToRevert("il movimento è già eliminato.");
            entry.SoftDelete(now);
            outcome.EntriesDeleted++;
        }
        else
        {
            var missing = RevertSupport.MissingMembers(snapshot, members);
            if (missing.Count > 0)
                throw ApiProblemException.Conflict("Non si può tornare a quella versione: " + RevertSupport.MissingText(missing));
            if (await RevertSupport.CurrencyClashAsync(db, groupId, snapshot, ct) is { } clash) throw ApiProblemException.Conflict(clash);
            var wasDeleted = entry.DeletedAt is not null;
            if (!RevertSupport.ApplyEntrySnapshot(entry, snapshot, members, now))
                throw NothingToRevert("il movimento è già com'era prima di questa modifica.");
            if (entry.DeletedAt is not null && !wasDeleted) outcome.EntriesDeleted++;
            else outcome.EntriesRestored++;
        }

        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Entry, ev.EntityId, before,
            Mapping.ToDto(entry, members), revertsEventId: ev.Id));
    }

    private async Task RevertMemberEventAsync(Guid groupId, AuditEvent ev, bool admin, RevertOutcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        if (!Guid.TryParse(ev.EntityId, out var memberId)) throw NotRevertable();
        var member = await db.Members.IgnoreQueryFilters().FirstOrDefaultAsync(m => m.Id == memberId && m.GroupId == groupId, ct);
        var snapshot = AuditSnapshots.ParseMember(ev.Before);
        if (snapshot is null && ev.Before is not null) throw NotRevertable();

        if (snapshot is null)
        {
            // L'evento ha creato il membro: tornare a prima = eliminarlo, se non ha movimenti.
            if (member is null) throw NothingToRevert("il membro non esiste già più.");
            if (!admin) await keys.EnsureCanManageAsync(memberId, ct);
            await GroupRules.EnsureMemberDeletableAsync(db, memberId, ct);
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
                AuditSnapshots.Of(member), null, revertsEventId: ev.Id));
            db.Members.Remove(member);
            outcome.MembersDeleted++;
            return;
        }

        if (member is null)
        {
            // Il membro è stato eliminato: si ricrea con lo stesso id.
            await EnsureNameFreeAsync(groupId, snapshot.Name, memberId, ct);
            member = RevertSupport.NewMember(groupId, snapshot, now);
            db.Members.Add(member);
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
                null, AuditSnapshots.Of(member), revertsEventId: ev.Id));
            outcome.MembersRestored++;
            return;
        }

        if (!admin) await keys.EnsureCanManageAsync(memberId, ct);
        var before = AuditSnapshots.Of(member);
        if (member.Name == snapshot.Name && (member.ArchivedAt is not null) == snapshot.IsArchived)
            throw NothingToRevert("il membro è già com'era prima di questa modifica.");
        if (member.Name != snapshot.Name) await EnsureNameFreeAsync(groupId, snapshot.Name, memberId, ct);
        RevertSupport.ApplyMemberSnapshot(member, snapshot, now);
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
            before, AuditSnapshots.Of(member), revertsEventId: ev.Id));
        outcome.MembersRestored++;
    }

    /// <summary>
    /// Annulla un import: elimina (logicamente) i movimenti del batch che nessuno ha toccato dopo, poi elimina o
    /// archivia i membri creati dallo stesso import che non hanno più movimenti attivi.
    /// </summary>
    private async Task RevertImportAsync(Guid groupId, AuditEvent ev, bool admin, RevertOutcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        if (ev.Action != AuditAction.Imported) throw NotRevertable();
        if (ev.BatchId is not { } batchId)
            throw ApiProblemException.Conflict(
                "Questo import non è annullabile: è stato fatto prima che gli import registrassero i movimenti che creano.");

        var batch = await db.AuditEvents.IgnoreQueryFilters().AsNoTracking()
            .Where(a => a.GroupId == groupId && a.BatchId == batchId && a.Id != ev.Id && a.EntityId != null)
            .Select(a => new { a.Id, a.Action, a.EntityType, EntityId = a.EntityId! })
            .ToListAsync(ct);
        var importedEvents = batch.Where(a => a.EntityType == AuditEntityType.Entry && a.Action == AuditAction.Imported)
            .ToDictionary(a => a.EntityId, a => a.Id);
        var createdMembers = batch.Where(a => a.EntityType == AuditEntityType.Member && a.Action == AuditAction.Created)
            .ToDictionary(a => a.EntityId, a => a.Id);
        var revertBatch = Guid.CreateVersion7();
        var members = await RevertSupport.LoadMembersAsync(db, groupId, ct);

        // Qualsiasi altro evento su un movimento del batch è arrivato dopo l'import: quel movimento non si tocca.
        var entryKeys = importedEvents.Keys.ToList();
        var touched = (await db.AuditEvents.IgnoreQueryFilters().AsNoTracking()
            .Where(a => a.GroupId == groupId && a.EntityType == AuditEntityType.Entry
                        && (a.BatchId == null || a.BatchId != batchId)
                        && a.EntityId != null && entryKeys.Contains(a.EntityId))
            .Select(a => a.EntityId!).Distinct().ToListAsync(ct)).ToHashSet();
        var entryIds = entryKeys.Select(Guid.Parse).ToList();
        var entries = await db.Entries.IgnoreQueryFilters().Include(e => e.Shares)
            .Where(e => e.GroupId == groupId && entryIds.Contains(e.Id))
            .AsSplitQuery().ToListAsync(ct);
        foreach (var entry in entries.OrderBy(e => e.Id))
        {
            var key = entry.Id.ToString();
            if (touched.Contains(key))
            {
                outcome.Skip(AuditEntityType.Entry, key, entry.Description,
                    entry.DeletedAt is null ? "Modificato dopo l'import: resta com'è." : "Già eliminato dopo l'import.");
                continue;
            }
            var before = Mapping.ToDto(entry, members);
            entry.SoftDelete(now);
            outcome.EntriesDeleted++;
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Entry, key, before,
                Mapping.ToDto(entry, members), revertsEventId: importedEvents[key], batchId: revertBatch));
        }
        // Le eliminazioni vanno in database prima di contare i movimenti attivi dei membri.
        await db.SaveChangesAsync(ct);

        var protectedIds = admin ? [] : await keys.ProtectedMemberIdsAsync(ct);
        foreach (var (key, createdEventId) in createdMembers.OrderBy(m => m.Key, StringComparer.Ordinal))
        {
            if (!Guid.TryParse(key, out var memberId) || !members.TryGetValue(memberId, out var member)) continue;
            if (await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.GroupId == groupId && e.DeletedAt == null
                    && (e.PaidById == memberId || e.Shares.Any(s => s.MemberId == memberId)), ct))
            {
                outcome.Skip(AuditEntityType.Member, key, member.Name, "Ha ancora movimenti attivi: resta nel gruppo.");
                continue;
            }
            var referenced = await GroupRules.IsMemberReferencedAsync(db, memberId, ct);
            if (referenced && member.ArchivedAt is not null) continue;
            if (protectedIds.Contains(memberId) && !keys.IsVerifiedAs(memberId))
            {
                outcome.Skip(AuditEntityType.Member, key, member.Name, "Il nome è protetto: può toglierlo solo chi lo usa.");
                continue;
            }
            var before = AuditSnapshots.Of(member);
            if (referenced)
            {
                // I movimenti eliminati lo citano ancora (sono ripristinabili): non si può cancellare, si archivia.
                member.ArchivedAt = now;
                outcome.MembersArchived++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, key, before,
                    AuditSnapshots.Of(member), revertsEventId: createdEventId, batchId: revertBatch));
            }
            else
            {
                db.Members.Remove(member);
                outcome.MembersDeleted++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, key, before, null,
                    revertsEventId: createdEventId, batchId: revertBatch));
            }
        }

        if (!outcome.Changed)
            throw NothingToRevert("i movimenti di questo import sono già stati eliminati o modificati.");

        var summary = new
        {
            entriesDeleted = outcome.EntriesDeleted,
            entriesSkipped = outcome.Skipped.Count(s => s.EntityType == AuditEntityType.Entry),
            membersDeleted = outcome.MembersDeleted,
            membersArchived = outcome.MembersArchived,
        };
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Import, ev.EntityId,
            AuditSnapshots.ParseElement(ev.After), summary, revertsEventId: ev.Id, batchId: revertBatch));
    }

    private async Task RevertGroupEventAsync(Guid groupId, AuditEvent ev, RevertOutcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        var snapshot = AuditSnapshots.ParseGroup(ev.Before);
        if (snapshot is null || AuditSnapshots.ParseGroup(ev.After) is null) throw NotRevertable();
        var g = await db.Groups.FirstAsync(x => x.Id == groupId, ct);
        var before = AuditSnapshots.Of(g);
        var currency = snapshot.Currency ?? g.Currency;
        await GroupRules.EnsureCurrencyAllowedAsync(db, g, currency, "tornare", ct);
        g.Name = snapshot.Name;
        g.Currency = currency;
        g.ArchivedAt = snapshot.IsArchived ? g.ArchivedAt ?? now : null;
        var after = AuditSnapshots.Of(g);
        if (after == before) throw NothingToRevert("il gruppo è già com'era prima di questa modifica.");
        outcome.GroupRestored = true;
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Group, groupId.ToString(), before, after,
            revertsEventId: ev.Id));
    }

    private static ApiProblemException NotRevertable() =>
        ApiProblemException.Conflict("Questo evento non è annullabile.");

    private static ApiProblemException NothingToRevert(string why) =>
        ApiProblemException.Conflict("Non c'è nulla da annullare: " + why);

    private async Task EnsureNameFreeAsync(Guid groupId, string name, Guid exceptId, CancellationToken ct)
    {
        if (await db.Members.IgnoreQueryFilters().AnyAsync(m => m.GroupId == groupId && m.Name == name && m.Id != exceptId, ct))
            throw ApiProblemException.Conflict($"Esiste già un membro che si chiama \"{name}\".");
    }
}
