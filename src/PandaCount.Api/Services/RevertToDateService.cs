using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// «Riporta il gruppo a una data» (amministrazione): annulla in un colpo solo le modifiche a movimenti e membri
/// successive a un istante. Come in <see cref="RevertService"/>, ogni passo è una modifica nuova registrata nello
/// storico con azione <c>reverted</c>; gli eventi dell'operazione hanno tutti lo stesso <c>batchId</c>.
/// </summary>
public sealed class RevertToDateService(
    PandaCountDbContext db,
    AuditWriter audit,
    TimeProvider time,
    ILogger<RevertToDateService> logger)
{
    /// <summary>
    /// Riporta movimenti e membri allo stato che avevano in <c>req.Timestamp</c>: per ogni entità con eventi
    /// successivi vale lo snapshot <c>before</c> del primo evento successivo (nessuno snapshot = creata dopo, quindi
    /// eliminata). Una sola transazione; con <c>DryRun</c> si fa tutto e poi si annulla la transazione, così
    /// l'anteprima è esattamente quello che succederebbe.
    /// </summary>
    public async Task<RevertResultDto> AdminRevertToAsync(Guid groupId, RevertToRequest req, CancellationToken ct)
    {
        await RevertSupport.EnsureGroupAsync(db, groupId, ct);
        var now = time.GetUtcNow();
        var at = req.Timestamp.ToUniversalTime();
        if (req.Timestamp == default) throw ApiProblemException.Validation("timestamp", "Indica la data e l'ora a cui riportare il gruppo.");
        if (at > now) throw ApiProblemException.Validation("timestamp", "La data non può essere nel futuro.");

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // Come l'import: un'operazione massiva alla volta per gruppo.
        var lockKey = groupId.ToString();
        await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_xact_lock(hashtextextended({lockKey}, 0))", ct);

        // Primo evento successivo all'istante, per ogni movimento e per ogni membro (gli eventi delle chiavi non
        // descrivono lo stato del membro).
        var firstIds = await db.AuditEvents.IgnoreQueryFilters()
            .Where(a => a.GroupId == groupId && a.CreatedAt > at && a.EntityId != null
                        && (a.EntityType == AuditEntityType.Entry
                            || (a.EntityType == AuditEntityType.Member
                                && (a.Action == AuditAction.Created || a.Action == AuditAction.Updated
                                    || a.Action == AuditAction.Deleted || a.Action == AuditAction.Reverted))))
            .GroupBy(a => new { a.EntityType, a.EntityId })
            .Select(g => g.Min(a => a.Id))
            .ToListAsync(ct);
        var firsts = await db.AuditEvents.IgnoreQueryFilters().AsNoTracking()
            .Where(a => a.GroupId == groupId && firstIds.Contains(a.Id))
            .OrderBy(a => a.Id)
            .ToListAsync(ct);

        var outcome = new RevertOutcome();
        var batchId = Guid.CreateVersion7();
        var members = await RevertSupport.LoadMembersAsync(db, groupId, ct);

        // --- Membri: chi non esisteva, chi deve tornare com'era.
        var createdAfter = new List<(Member Member, AuditEvent First)>();
        var toRestore = new List<(Guid Id, MemberSnapshot Snapshot, AuditEvent First)>();
        foreach (var ev in firsts.Where(e => e.EntityType == AuditEntityType.Member))
        {
            if (!Guid.TryParse(ev.EntityId, out var id)) continue;
            var snapshot = AuditSnapshots.ParseMember(ev.Before);
            if (snapshot is not null) toRestore.Add((id, snapshot, ev));
            else if (ev.Before is null && members.TryGetValue(id, out var m)) createdAfter.Add((m, ev));
        }

        // 1. I membri nati dopo e mai usati si eliminano subito (liberano il nome).
        var referenced = await ReferencedMemberIdsAsync(groupId, ct);
        var pendingRemoval = new List<(Member Member, AuditEvent First)>();
        foreach (var (member, first) in createdAfter)
        {
            if (referenced.Contains(member.Id))
            {
                pendingRemoval.Add((member, first));
                continue;
            }
            DeleteMember(groupId, member, first, batchId, outcome);
            members.Remove(member.Id);
        }

        // Un nome tenuto da un membro che non cambia non si può riprendere: quel membro si salta.
        var restoreIds = toRestore.Select(r => r.Id).ToHashSet();
        var fixedNames = members.Values.Where(m => !restoreIds.Contains(m.Id)).Select(m => m.Name).ToHashSet(StringComparer.Ordinal);
        var originals = new Dictionary<Guid, MemberSnapshot>();
        var restorable = new List<(Guid Id, MemberSnapshot Snapshot, AuditEvent First)>();
        foreach (var r in toRestore)
        {
            if (fixedNames.Contains(r.Snapshot.Name))
            {
                outcome.Skip(AuditEntityType.Member, r.Id.ToString(), r.Snapshot.Name,
                    "Il nome è ora usato da un altro membro: resta com'è.");
                continue;
            }
            restorable.Add(r);
            if (members.TryGetValue(r.Id, out var m)) originals[r.Id] = AuditSnapshots.Of(m);
        }
        // Scambi di nome tra membri (A↔B): prima un nome provvisorio, altrimenti l'indice unico rifiuta il passaggio.
        var renaming = restorable.Where(r => members.TryGetValue(r.Id, out var m) && m.Name != r.Snapshot.Name).ToList();
        var currentNames = members.Values.Select(m => m.Name).ToHashSet(StringComparer.Ordinal);
        if (renaming.Any(r => currentNames.Contains(r.Snapshot.Name)))
            foreach (var r in renaming) members[r.Id].Name = "~" + r.Id.ToString("N");
        await db.SaveChangesAsync(ct);

        // 2. Membri ricreati o riportati a nome e archiviazione di allora.
        foreach (var r in restorable)
        {
            if (!members.TryGetValue(r.Id, out var member))
            {
                member = RevertSupport.NewMember(groupId, r.Snapshot, now);
                db.Members.Add(member);
                members[r.Id] = member;
                outcome.MembersRestored++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, r.Id.ToString(),
                    null, AuditSnapshots.Of(member), revertsEventId: r.First.Id, batchId: batchId));
                continue;
            }
            RevertSupport.ApplyMemberSnapshot(member, r.Snapshot, now);
            var after = AuditSnapshots.Of(member);
            if (after == originals[r.Id]) continue;
            outcome.MembersRestored++;
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, r.Id.ToString(),
                originals[r.Id], after, revertsEventId: r.First.Id, batchId: batchId));
        }
        await db.SaveChangesAsync(ct);

        // 3. Movimenti.
        var entryFirsts = firsts.Where(e => e.EntityType == AuditEntityType.Entry && Guid.TryParse(e.EntityId, out _))
            .ToDictionary(e => Guid.Parse(e.EntityId!));
        var entryIds = entryFirsts.Keys.ToList();
        var entries = await db.Entries.IgnoreQueryFilters().Include(e => e.Shares)
            .Where(e => e.GroupId == groupId && entryIds.Contains(e.Id))
            .AsSplitQuery().ToListAsync(ct);
        foreach (var entry in entries.OrderBy(e => e.Id))
        {
            var first = entryFirsts[entry.Id];
            var before = Mapping.ToDto(entry, members);
            var snapshot = AuditSnapshots.ParseEntry(first.Before);
            if (snapshot is null)
            {
                if (first.Before is not null || entry.DeletedAt is not null) continue;
                entry.SoftDelete(now);
                outcome.EntriesDeleted++;
            }
            else
            {
                var missing = RevertSupport.MissingMembers(snapshot, members);
                if (missing.Count > 0)
                {
                    outcome.Skip(AuditEntityType.Entry, entry.Id.ToString(), entry.Description, RevertSupport.MissingText(missing));
                    continue;
                }
                if (await RevertSupport.CurrencyClashAsync(db, groupId, snapshot, ct) is { } clash)
                {
                    outcome.Skip(AuditEntityType.Entry, entry.Id.ToString(), entry.Description, clash);
                    continue;
                }
                var wasDeleted = entry.DeletedAt is not null;
                if (!RevertSupport.ApplyEntrySnapshot(entry, snapshot, members, now)) continue;
                if (entry.DeletedAt is not null && !wasDeleted) outcome.EntriesDeleted++;
                else outcome.EntriesRestored++;
            }
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Entry, entry.Id.ToString(), before,
                Mapping.ToDto(entry, members), revertsEventId: first.Id, batchId: batchId));
        }
        await db.SaveChangesAsync(ct);

        // 4. Membri nati dopo che avevano movimenti: ora che i movimenti sono tornati indietro, si eliminano se
        //    nessuno li cita più; altrimenti (li citano movimenti eliminati, ripristinabili) si archiviano.
        if (pendingRemoval.Count > 0)
        {
            referenced = await ReferencedMemberIdsAsync(groupId, ct);
            foreach (var (member, first) in pendingRemoval)
            {
                if (!referenced.Contains(member.Id))
                {
                    DeleteMember(groupId, member, first, batchId, outcome);
                    continue;
                }
                if (member.ArchivedAt is not null) continue;
                var before = AuditSnapshots.Of(member);
                member.ArchivedAt = now;
                outcome.MembersArchived++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, member.Id.ToString(),
                    before, AuditSnapshots.Of(member), revertsEventId: first.Id, batchId: batchId));
            }
        }

        if (outcome.Changed)
        {
            // Riga riassuntiva dell'operazione, sul gruppo.
            var summary = new
            {
                revertTo = at,
                entriesRestored = outcome.EntriesRestored,
                entriesDeleted = outcome.EntriesDeleted,
                membersRestored = outcome.MembersRestored,
                membersDeleted = outcome.MembersDeleted,
                membersArchived = outcome.MembersArchived,
                skipped = outcome.Skipped.Count,
            };
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Group, groupId.ToString(), null, summary,
                batchId: batchId));
        }
        await db.SaveChangesAsync(ct);

        if (req.DryRun)
        {
            await tx.RollbackAsync(ct);
            return outcome.ToDto(dryRun: true);
        }
        await tx.CommitAsync(ct);
        logger.LogInformation(
            "Amministrazione: gruppo {GroupId} riportato al {Timestamp:o}: {EntriesRestored} movimenti ripristinati, {EntriesDeleted} eliminati, {Members} membri cambiati, {Skipped} saltati.",
            groupId, at, outcome.EntriesRestored, outcome.EntriesDeleted,
            outcome.MembersRestored + outcome.MembersDeleted + outcome.MembersArchived, outcome.Skipped.Count);
        return outcome.ToDto(dryRun: false);
    }

    private void DeleteMember(Guid groupId, Member member, AuditEvent first, Guid batchId, RevertOutcome outcome)
    {
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, member.Id.ToString(),
            AuditSnapshots.Of(member), null, revertsEventId: first.Id, batchId: batchId));
        db.Members.Remove(member);
        outcome.MembersDeleted++;
    }

    private async Task<HashSet<Guid>> ReferencedMemberIdsAsync(Guid groupId, CancellationToken ct)
    {
        var ids = await db.Entries.IgnoreQueryFilters().Where(e => e.GroupId == groupId).Select(e => e.PaidById).Distinct().ToListAsync(ct);
        ids.AddRange(await db.EntryShares.IgnoreQueryFilters().Where(s => s.Entry!.GroupId == groupId)
            .Select(s => s.MemberId).Distinct().ToListAsync(ct));
        return ids.ToHashSet();
    }
}
