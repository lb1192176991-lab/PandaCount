using System.Text.Json;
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
        await EnsureGroupAsync(groupId, ct);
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
        var outcome = new Outcome();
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

    private async Task RevertEntryEventAsync(Guid groupId, AuditEvent ev, Outcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        if (!Guid.TryParse(ev.EntityId, out var entryId)) throw NotRevertable();
        var entry = await db.Entries.IgnoreQueryFilters().Include(e => e.Shares)
                        .FirstOrDefaultAsync(e => e.Id == entryId && e.GroupId == groupId, ct)
                    ?? throw ApiProblemException.Conflict("Il movimento non esiste più.");
        var members = await LoadMembersAsync(groupId, ct);
        var before = Mapping.ToDto(entry, members);

        // Senza "before" l'evento ha fatto nascere il movimento (creato o importato): tornare a prima = eliminarlo.
        var snapshot = ParseEntry(ev.Before);
        if (snapshot is null)
        {
            if (ev.Before is not null) throw NotRevertable();
            if (entry.DeletedAt is not null) throw NothingToRevert("il movimento è già eliminato.");
            SoftDelete(entry, now);
            outcome.EntriesDeleted++;
        }
        else
        {
            var missing = MissingMembers(snapshot, members);
            if (missing.Count > 0)
                throw ApiProblemException.Conflict("Non si può tornare a quella versione: " + MissingText(missing));
            if (await CurrencyClashAsync(groupId, snapshot, ct) is { } clash) throw ApiProblemException.Conflict(clash);
            var wasDeleted = entry.DeletedAt is not null;
            if (!ApplyEntrySnapshot(entry, snapshot, members, now))
                throw NothingToRevert("il movimento è già com'era prima di questa modifica.");
            if (entry.DeletedAt is not null && !wasDeleted) outcome.EntriesDeleted++;
            else outcome.EntriesRestored++;
        }

        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Entry, ev.EntityId, before,
            Mapping.ToDto(entry, members), revertsEventId: ev.Id));
    }

    private async Task RevertMemberEventAsync(Guid groupId, AuditEvent ev, bool admin, Outcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        if (!Guid.TryParse(ev.EntityId, out var memberId)) throw NotRevertable();
        var member = await db.Members.IgnoreQueryFilters().FirstOrDefaultAsync(m => m.Id == memberId && m.GroupId == groupId, ct);
        var snapshot = ParseMember(ev.Before);
        if (snapshot is null && ev.Before is not null) throw NotRevertable();

        if (snapshot is null)
        {
            // L'evento ha creato il membro: tornare a prima = eliminarlo, se non ha movimenti.
            if (member is null) throw NothingToRevert("il membro non esiste già più.");
            if (!admin) await keys.EnsureCanManageAsync(memberId, ct);
            if (await IsReferencedAsync(memberId, ct))
                throw ApiProblemException.Conflict("Il membro ha dei movimenti: non si può eliminare, ma puoi archiviarlo.");
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
                Mapping.ToSnapshot(member), null, revertsEventId: ev.Id));
            db.Members.Remove(member);
            outcome.MembersDeleted++;
            return;
        }

        if (member is null)
        {
            // Il membro è stato eliminato: si ricrea con lo stesso id.
            await EnsureNameFreeAsync(groupId, snapshot.Name, memberId, ct);
            member = NewMember(groupId, snapshot, now);
            db.Members.Add(member);
            outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
                null, Mapping.ToSnapshot(member), revertsEventId: ev.Id));
            outcome.MembersRestored++;
            return;
        }

        if (!admin) await keys.EnsureCanManageAsync(memberId, ct);
        var before = Mapping.ToSnapshot(member);
        if (member.Name == snapshot.Name && (member.ArchivedAt is not null) == snapshot.IsArchived)
            throw NothingToRevert("il membro è già com'era prima di questa modifica.");
        if (member.Name != snapshot.Name) await EnsureNameFreeAsync(groupId, snapshot.Name, memberId, ct);
        ApplyMemberSnapshot(member, snapshot, now);
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, ev.EntityId,
            before, Mapping.ToSnapshot(member), revertsEventId: ev.Id));
        outcome.MembersRestored++;
    }

    /// <summary>
    /// Annulla un import: elimina (logicamente) i movimenti del batch che nessuno ha toccato dopo, poi elimina o
    /// archivia i membri creati dallo stesso import che non hanno più movimenti attivi.
    /// </summary>
    private async Task RevertImportAsync(Guid groupId, AuditEvent ev, bool admin, Outcome outcome, DateTimeOffset now, CancellationToken ct)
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
        var members = await LoadMembersAsync(groupId, ct);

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
            SoftDelete(entry, now);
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
            var referenced = await IsReferencedAsync(memberId, ct);
            if (referenced && member.ArchivedAt is not null) continue;
            if (protectedIds.Contains(memberId) && !keys.IsVerifiedAs(memberId))
            {
                outcome.Skip(AuditEntityType.Member, key, member.Name, "Il nome è protetto: può toglierlo solo chi lo usa.");
                continue;
            }
            var before = Mapping.ToSnapshot(member);
            if (referenced)
            {
                // I movimenti eliminati lo citano ancora (sono ripristinabili): non si può cancellare, si archivia.
                member.ArchivedAt = now;
                outcome.MembersArchived++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, key, before,
                    Mapping.ToSnapshot(member), revertsEventId: createdEventId, batchId: revertBatch));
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
            ev.After is null ? null : JsonDocument.Parse(ev.After).RootElement, summary, revertsEventId: ev.Id, batchId: revertBatch));
    }

    private async Task RevertGroupEventAsync(Guid groupId, AuditEvent ev, Outcome outcome, DateTimeOffset now, CancellationToken ct)
    {
        var snapshot = ParseGroup(ev.Before);
        if (snapshot is null || ParseGroup(ev.After) is null) throw NotRevertable();
        var g = await db.Groups.FirstAsync(x => x.Id == groupId, ct);
        var before = new GroupSnapshot(g.Id, g.Name, g.Currency, g.ArchivedAt is not null);
        var currency = snapshot.Currency ?? g.Currency;
        if (currency != g.Currency
            && await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.GroupId == groupId && e.OriginalCurrency == currency, ct))
            throw ApiProblemException.Conflict(
                $"Nel gruppo ci sono movimenti inseriti in {currency} come valuta estera: la valuta del gruppo non può tornare {currency}.");
        g.Name = snapshot.Name;
        g.Currency = currency;
        g.ArchivedAt = snapshot.IsArchived ? g.ArchivedAt ?? now : null;
        var after = new GroupSnapshot(g.Id, g.Name, g.Currency, g.ArchivedAt is not null);
        if (after == before) throw NothingToRevert("il gruppo è già com'era prima di questa modifica.");
        outcome.GroupRestored = true;
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Group, groupId.ToString(), before, after,
            revertsEventId: ev.Id));
    }

    // --- Riporta il gruppo a una data ----------------------------------------------------------

    /// <summary>
    /// Riporta movimenti e membri allo stato che avevano in <c>req.Timestamp</c>: per ogni entità con eventi
    /// successivi vale lo snapshot <c>before</c> del primo evento successivo (nessuno snapshot = creata dopo, quindi
    /// eliminata). Una sola transazione; con <c>DryRun</c> si fa tutto e poi si annulla la transazione, così
    /// l'anteprima è esattamente quello che succederebbe.
    /// </summary>
    public async Task<RevertResultDto> AdminRevertToAsync(Guid groupId, RevertToRequest req, CancellationToken ct)
    {
        await EnsureGroupAsync(groupId, ct);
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

        var outcome = new Outcome();
        var batchId = Guid.CreateVersion7();
        var members = await LoadMembersAsync(groupId, ct);

        // --- Membri: chi non esisteva, chi deve tornare com'era.
        var createdAfter = new List<(Member Member, AuditEvent First)>();
        var toRestore = new List<(Guid Id, MemberSnapshot Snapshot, AuditEvent First)>();
        foreach (var ev in firsts.Where(e => e.EntityType == AuditEntityType.Member))
        {
            if (!Guid.TryParse(ev.EntityId, out var id)) continue;
            var snapshot = ParseMember(ev.Before);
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
            if (members.TryGetValue(r.Id, out var m)) originals[r.Id] = Mapping.ToSnapshot(m);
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
                member = NewMember(groupId, r.Snapshot, now);
                db.Members.Add(member);
                members[r.Id] = member;
                outcome.MembersRestored++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, r.Id.ToString(),
                    null, Mapping.ToSnapshot(member), revertsEventId: r.First.Id, batchId: batchId));
                continue;
            }
            ApplyMemberSnapshot(member, r.Snapshot, now);
            var after = Mapping.ToSnapshot(member);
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
            var snapshot = ParseEntry(first.Before);
            if (snapshot is null)
            {
                if (first.Before is not null || entry.DeletedAt is not null) continue;
                SoftDelete(entry, now);
                outcome.EntriesDeleted++;
            }
            else
            {
                var missing = MissingMembers(snapshot, members);
                if (missing.Count > 0)
                {
                    outcome.Skip(AuditEntityType.Entry, entry.Id.ToString(), entry.Description, MissingText(missing));
                    continue;
                }
                if (await CurrencyClashAsync(groupId, snapshot, ct) is { } clash)
                {
                    outcome.Skip(AuditEntityType.Entry, entry.Id.ToString(), entry.Description, clash);
                    continue;
                }
                var wasDeleted = entry.DeletedAt is not null;
                if (!ApplyEntrySnapshot(entry, snapshot, members, now)) continue;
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
                var before = Mapping.ToSnapshot(member);
                member.ArchivedAt = now;
                outcome.MembersArchived++;
                outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, member.Id.ToString(),
                    before, Mapping.ToSnapshot(member), revertsEventId: first.Id, batchId: batchId));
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

    private void DeleteMember(Guid groupId, Member member, AuditEvent first, Guid batchId, Outcome outcome)
    {
        outcome.Events.Add(audit.AddFor(groupId, AuditAction.Reverted, AuditEntityType.Member, member.Id.ToString(),
            Mapping.ToSnapshot(member), null, revertsEventId: first.Id, batchId: batchId));
        db.Members.Remove(member);
        outcome.MembersDeleted++;
    }

    // --- Dettagli ------------------------------------------------------------------------------

    private sealed class Outcome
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

    /// <summary>Snapshot del gruppo negli eventi di AdminService (quelli vecchi non hanno la valuta).</summary>
    private sealed record GroupSnapshot(Guid Id, string Name, string? Currency, bool IsArchived);

    private static ApiProblemException NotRevertable() =>
        ApiProblemException.Conflict("Questo evento non è annullabile.");

    private static ApiProblemException NothingToRevert(string why) =>
        ApiProblemException.Conflict("Non c'è nulla da annullare: " + why);

    private async Task EnsureGroupAsync(Guid groupId, CancellationToken ct)
    {
        if (!await db.Groups.AnyAsync(g => g.Id == groupId, ct)) throw ApiProblemException.NotFound("Gruppo");
    }

    private Task<Dictionary<Guid, Member>> LoadMembersAsync(Guid groupId, CancellationToken ct) =>
        db.Members.IgnoreQueryFilters().Where(m => m.GroupId == groupId).ToDictionaryAsync(m => m.Id, ct);

    /// <summary>Il membro compare in qualche movimento, anche eliminato (come per DELETE /api/members/{id}).</summary>
    private async Task<bool> IsReferencedAsync(Guid memberId, CancellationToken ct) =>
        await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.PaidById == memberId, ct)
        || await db.EntryShares.IgnoreQueryFilters().AnyAsync(s => s.MemberId == memberId, ct);

    private async Task<HashSet<Guid>> ReferencedMemberIdsAsync(Guid groupId, CancellationToken ct)
    {
        var ids = await db.Entries.IgnoreQueryFilters().Where(e => e.GroupId == groupId).Select(e => e.PaidById).Distinct().ToListAsync(ct);
        ids.AddRange(await db.EntryShares.IgnoreQueryFilters().Where(s => s.Entry!.GroupId == groupId)
            .Select(s => s.MemberId).Distinct().ToListAsync(ct));
        return ids.ToHashSet();
    }

    private async Task EnsureNameFreeAsync(Guid groupId, string name, Guid exceptId, CancellationToken ct)
    {
        if (await db.Members.IgnoreQueryFilters().AnyAsync(m => m.GroupId == groupId && m.Name == name && m.Id != exceptId, ct))
            throw ApiProblemException.Conflict($"Esiste già un membro che si chiama \"{name}\".");
    }

    /// <summary>Un movimento in valuta estera non può avere come valuta originale quella (attuale) del gruppo.</summary>
    private async Task<string?> CurrencyClashAsync(Guid groupId, EntryDto snapshot, CancellationToken ct)
    {
        if (snapshot.OriginalCurrency is null) return null;
        var currency = await db.Groups.AsNoTracking().Where(g => g.Id == groupId).Select(g => g.Currency).FirstAsync(ct);
        return snapshot.OriginalCurrency == currency
            ? $"Quella versione era in {currency} come valuta estera, ma ora {currency} è la valuta del gruppo."
            : null;
    }

    private static Member NewMember(Guid groupId, MemberSnapshot snapshot, DateTimeOffset now) => new()
    {
        Id = snapshot.Id,
        GroupId = groupId,
        Name = snapshot.Name,
        ArchivedAt = snapshot.IsArchived ? now : null,
        CreatedAt = snapshot.CreatedAt,
    };

    private static void ApplyMemberSnapshot(Member member, MemberSnapshot snapshot, DateTimeOffset now)
    {
        member.Name = snapshot.Name;
        member.ArchivedAt = snapshot.IsArchived ? member.ArchivedAt ?? now : null;
    }

    private static void SoftDelete(Entry entry, DateTimeOffset now)
    {
        entry.DeletedAt = now;
        entry.UpdatedAt = now;
        entry.Version++;
    }

    private static List<string> MissingMembers(EntryDto snapshot, IReadOnlyDictionary<Guid, Member> members)
    {
        var missing = new List<string>();
        if (!members.ContainsKey(snapshot.PaidById)) missing.Add(snapshot.PaidByName);
        missing.AddRange(snapshot.Shares.Where(s => !members.ContainsKey(s.MemberId)).Select(s => s.MemberName));
        return missing.Distinct(StringComparer.Ordinal).ToList();
    }

    private static string MissingText(List<string> names) =>
        names.Count == 1
            ? $"«{names[0]}» non fa più parte del gruppo."
            : string.Join(", ", names.Select(n => $"«{n}»")) + " non fanno più parte del gruppo.";

    /// <summary>
    /// Riapplica lo snapshot al movimento: contenuto, quote (con gli importi originali) e stato eliminato/attivo.
    /// La versione cresce di 1. False se il movimento è già così (non cambia nulla).
    /// Il confronto è sui campi, mai sul testo dello snapshot (quelli vecchi non hanno versione né valuta).
    /// </summary>
    private static bool ApplyEntrySnapshot(Entry entry, EntryDto snapshot, IReadOnlyDictionary<Guid, Member> members, DateTimeOffset now)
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

    private static EntryDto? ParseEntry(string? json)
    {
        var dto = Parse<EntryDto>(json);
        return dto is { Shares: not null, Description: not null } && dto.Id != Guid.Empty ? dto : null;
    }

    private static MemberSnapshot? ParseMember(string? json)
    {
        var dto = Parse<MemberSnapshot>(json);
        return dto is { Name.Length: > 0 } && dto.Id != Guid.Empty ? dto : null;
    }

    private static GroupSnapshot? ParseGroup(string? json)
    {
        var dto = Parse<GroupSnapshot>(json);
        return dto is { Name.Length: > 0 } && dto.Id != Guid.Empty ? dto : null;
    }

    /// <summary>Snapshot dello storico; null se manca o ha un'altra forma (es. gli eventi delle chiavi o i riepiloghi).</summary>
    private static T? Parse<T>(string? json) where T : class
    {
        if (json is null) return null;
        try
        {
            return JsonSerializer.Deserialize<T>(json, AuditWriter.SnapshotJson);
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
