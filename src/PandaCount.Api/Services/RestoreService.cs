using System.Buffers;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using NpgsqlTypes;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Ripristino di un backup come gruppo NUOVO (amministrazione).
/// <para>
/// Il file di ripristino è input non fidato anche se arriva dall'amministrazione: ha limiti di dimensione e di
/// conteggio (in <see cref="BackupService"/>), ogni campo è validato con le regole dell'API (<see cref="BackupParser"/>),
/// ogni riferimento deve puntare dentro il file e nessuna riga può finire in un gruppo diverso da quello creato qui.
/// Il ripristino fa solo INSERT (lo storico è append-only) in un'unica transazione: o entra tutto, o niente.
/// </para>
/// </summary>
public sealed class RestoreService(
    PandaCountDbContext db,
    AuditWriter audit,
    TimeProvider time,
    ILogger<RestoreService> logger)
{
    /// <summary>Annidamento massimo del JSON (gli snapshot dello storico ne usano 3).</summary>
    private const int MaxJsonDepth = 16;

    private const int AuditInsertBatch = 2_000;
    private const string CopySuffix = " (copia)";

    /// <summary>
    /// Crea un gruppo nuovo dal file di backup, con un link nuovo. Con gli stessi id se nell'istanza non esistono
    /// già (altrimenti 409); con <paramref name="newIds"/> tutti gli id vengono rigenerati e le chiavi dei nomi
    /// protetti si scartano.
    /// </summary>
    public async Task<RestoreGroupResultDto> RestoreAsync(Stream content, bool newIds, CancellationToken ct)
    {
        var bytes = await ReadLimitedAsync(content, ct);

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = MaxJsonDepth });
        }
        catch (JsonException ex)
        {
            throw ApiProblemException.Validation("file", $"Il file non è un JSON valido: {ex.Message}");
        }

        ParsedBackup parsed;
        using (doc)
        {
            // Con newIds ogni id del file (anche dentro gli snapshot dello storico) passa da questa mappa: nel gruppo
            // nuovo non resta nessun id scelto da chi ha scritto il file.
            var remap = new Dictionary<Guid, Guid>();
            Guid Map(Guid old)
            {
                if (!newIds) return old;
                if (!remap.TryGetValue(old, out var fresh)) remap[old] = fresh = Guid.CreateVersion7();
                return fresh;
            }
            parsed = new BackupParser(Map, remapSnapshots: newIds).Parse(doc.RootElement);
        }

        try
        {
            return await ApplyAsync(parsed, newIds, ct);
        }
        catch (Exception ex) when (PostgresErrors.Find(ex) is { } pg)
        {
            // Ultima difesa: quello che la validazione non ha previsto e il database rifiuta non deve diventare un 500.
            if (pg.SqlState == PostgresErrorCodes.UniqueViolation)
                throw new ApiProblemException(StatusCodes.Status409Conflict,
                    "Alcuni elementi del backup esistono già in questa istanza: ripristinalo come copia.",
                    code: BackupProblemCodes.IdsInUse);
            if (pg.SqlState.StartsWith("22", StringComparison.Ordinal) || pg.SqlState.StartsWith("23", StringComparison.Ordinal))
            {
                logger.LogWarning("Ripristino rifiutato dal database: {SqlState} {Constraint}.", pg.SqlState, pg.ConstraintName);
                throw ApiProblemException.Validation("file", "Il backup contiene dati che il database non accetta: non è stato ripristinato nulla.");
            }
            throw;
        }
    }

    /// <summary>Legge al massimo <see cref="BackupService.MaxFileBytes"/>: oltre risponde 413 anche senza Content-Length.</summary>
    private static async Task<byte[]> ReadLimitedAsync(Stream content, CancellationToken ct)
    {
        using var buffer = new MemoryStream();
        var chunk = ArrayPool<byte>.Shared.Rent(81920);
        try
        {
            int read;
            while ((read = await content.ReadAsync(chunk, ct)) > 0)
            {
                if (buffer.Length + read > BackupService.MaxFileBytes)
                    throw new ApiProblemException(StatusCodes.Status413PayloadTooLarge,
                        $"File troppo grande (massimo {BackupService.MaxFileBytes / 1024 / 1024} MB).");
                buffer.Write(chunk, 0, read);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(chunk);
        }
        return buffer.ToArray();
    }

    private async Task<RestoreGroupResultDto> ApplyAsync(ParsedBackup b, bool newIds, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (!newIds) await EnsureIdsAreFreeAsync(b, ct);

        var now = time.GetUtcNow();
        var token = Secrets.GenerateToken();
        var groupName = b.Group.Name;
        if (newIds && groupName.Length + CopySuffix.Length <= AdminService.MaxGroupNameLength) groupName += CopySuffix;

        // Ogni riga prende il group_id del gruppo creato qui: il file non può indicarne un altro.
        var group = new Group
        {
            Id = b.Group.Id,
            Name = groupName,
            Currency = b.Group.Currency,
            AccessTokenHash = Secrets.Hash(token),
            TokenRotatedAt = now,
            ArchivedAt = b.Group.ArchivedAt,
            CreatedAt = b.Group.CreatedAt,
        };
        var keys = newIds ? [] : b.Keys;

        db.ChangeTracker.AutoDetectChangesEnabled = false;
        db.Groups.Add(group);
        db.Members.AddRange(b.Members.Select(m => new Member
        {
            Id = m.Id,
            GroupId = group.Id,
            Name = m.Name,
            CreatedAt = m.CreatedAt,
            ArchivedAt = m.ArchivedAt,
            Iban = m.Payment?.Iban,
            PaypalMe = m.Payment?.PaypalMe,
            PaymentNote = m.Payment?.Note,
        }));
        db.MemberKeys.AddRange(keys.Select(k => new MemberKey
        {
            Id = k.Id,
            GroupId = group.Id,
            MemberId = k.MemberId,
            KeyHash = k.Hash,
            Kind = MemberKeyKind.Device,
            Label = k.Label,
            CreatedAt = k.CreatedAt,
            LastUsedAt = k.LastUsedAt,
        }));
        db.Entries.AddRange(b.Entries.Select(e => new Entry
        {
            Id = e.Id,
            GroupId = group.Id,
            Date = e.Date,
            Type = e.Type,
            Description = e.Description,
            Category = e.Category,
            PaidById = e.PaidById,
            TotalCents = e.TotalCents,
            OriginalCurrency = e.OriginalCurrency,
            OriginalTotalCents = e.OriginalTotalCents,
            ExchangeRate = e.ExchangeRate,
            Version = e.Version,
            CreatedAt = e.CreatedAt,
            UpdatedAt = e.UpdatedAt,
            DeletedAt = e.DeletedAt,
            Shares = e.Shares.Select(s => new EntryShare
            {
                EntryId = e.Id,
                MemberId = s.MemberId,
                AmountCents = s.AmountCents,
                OriginalAmountCents = s.OriginalAmountCents,
            }).ToList(),
        }));
        await db.SaveChangesAsync(ct);

        await InsertAuditEventsAsync(group.Id, b.Events, ct);

        // Evento finale dell'amministrazione: dice da dove arriva il gruppo. Il token non compare mai nello storico.
        audit.AddFor(group.Id, AuditAction.Restored, AuditEntityType.Group, group.Id.ToString(), null, new
        {
            id = group.Id,
            name = group.Name,
            currency = group.Currency,
            isArchived = group.ArchivedAt is not null,
            source = "backup",
            formatVersion = BackupFormat.Version,
            exportedAt = b.ExportedAt,
            originalGroupId = b.OriginalGroupId,
            newIds,
            members = b.Members.Count,
            entries = b.Entries.Count,
            auditEvents = b.Events.Count,
            memberKeys = keys.Count,
        });
        db.ChangeTracker.DetectChanges();
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);

        logger.LogInformation(
            "Amministrazione: ripristinato il gruppo {GroupId} \"{GroupName}\" da un backup ({Members} membri, {Entries} movimenti, {Events} eventi, {Keys} chiavi, id nuovi: {NewIds}).",
            group.Id, group.Name, b.Members.Count, b.Entries.Count, b.Events.Count, keys.Count, newIds);

        var dto = new AdminGroupDto(group.Id, group.Name, group.Currency, group.ArchivedAt is not null, group.CreatedAt, group.TokenRotatedAt,
            b.Members.Count, b.Entries.Count(e => e.DeletedAt is null), now);
        return new RestoreGroupResultDto(dto, new GroupLinkDto(token, "/g#" + token), newIds,
            b.Members.Count, b.Entries.Count, b.Events.Count, keys.Count);
    }

    /// <summary>
    /// Con gli id del file: nessuno deve esistere già nell'istanza. Vale anche per gli id che lo storico cita senza
    /// che l'elemento sia nel file (es. un membro eliminato): se esistessero altrove, lo storico del gruppo nuovo
    /// punterebbe a dati di un altro gruppo.
    /// </summary>
    private async Task EnsureIdsAreFreeAsync(ParsedBackup b, CancellationToken ct)
    {
        if (await db.Groups.AnyAsync(g => g.Id == b.Group.Id, ct))
            throw new ApiProblemException(StatusCodes.Status409Conflict,
                "In questa istanza esiste già un gruppo con lo stesso id del backup. Per averne una copia ripristinalo con id nuovi (newIds=true).",
                code: BackupProblemCodes.GroupExists);

        var cited = b.CitedIds.ToArray();
        var memberIds = b.Members.Select(m => m.Id).Concat(cited).ToArray();
        var entryIds = b.Entries.Select(e => e.Id).Concat(cited).ToArray();
        var keyIds = b.Keys.Select(k => k.Id).ToArray();
        var inUse = await db.Members.IgnoreQueryFilters().AnyAsync(m => memberIds.Contains(m.Id), ct)
                    || await db.Entries.IgnoreQueryFilters().AnyAsync(e => entryIds.Contains(e.Id), ct)
                    || await db.MemberKeys.IgnoreQueryFilters().AnyAsync(k => keyIds.Contains(k.Id), ct)
                    || await db.Groups.AnyAsync(g => cited.Contains(g.Id), ct);
        if (inUse)
            throw new ApiProblemException(StatusCodes.Status409Conflict,
                "Membri, movimenti o chiavi del backup esistono già in questa istanza, in un altro gruppo. Per averne una copia ripristinalo con id nuovi (newIds=true).",
                code: BackupProblemCodes.IdsInUse);
    }

    /// <summary>
    /// Reinserisce lo storico con le date originali. Gli id sono nuovi (presi dalla sequenza, nello stesso ordine
    /// del file) e noti prima dell'INSERT: così <c>reverts_event_id</c> si scrive già rimappato, senza UPDATE,
    /// che il trigger append-only rifiuterebbe.
    /// </summary>
    private async Task InsertAuditEventsAsync(Guid groupId, IReadOnlyList<ParsedEvent> events, CancellationToken ct)
    {
        if (events.Count == 0) return;

        var ids = await db.Database
            .SqlQueryRaw<long>("SELECT nextval(pg_get_serial_sequence('audit_events', 'id')) AS \"Value\" FROM generate_series(1, {0})", events.Count)
            .ToListAsync(ct);
        ids.Sort();
        var newId = new Dictionary<long, long>(events.Count);
        for (var i = 0; i < events.Count; i++) newId[events[i].Id] = ids[i];

        const string sql = """
            INSERT INTO audit_events
                (id, group_id, created_at, actor, actor_member_id, actor_verified, action, entity_type, entity_id, "before", "after", reverts_event_id, batch_id)
            OVERRIDING SYSTEM VALUE
            SELECT t.id, @group_id, t.created_at, t.actor, t.actor_member_id, t.actor_verified, t.action, t.entity_type, t.entity_id,
                   t.before_json::jsonb, t.after_json::jsonb, t.reverts_event_id, t.batch_id
            FROM unnest(@ids, @created, @actors, @actor_members, @verified, @actions, @entity_types, @entity_ids, @befores, @afters, @reverts, @batches)
                AS t(id, created_at, actor, actor_member_id, actor_verified, action, entity_type, entity_id, before_json, after_json, reverts_event_id, batch_id)
            ORDER BY t.id
            """;

        for (var start = 0; start < events.Count; start += AuditInsertBatch)
        {
            ct.ThrowIfCancellationRequested();
            var chunk = events.Skip(start).Take(AuditInsertBatch).ToList();
            object[] parameters =
            [
                new NpgsqlParameter("group_id", NpgsqlDbType.Uuid) { Value = groupId },
                Array("ids", NpgsqlDbType.Bigint, chunk.Select(e => newId[e.Id]).ToArray()),
                Array("created", NpgsqlDbType.TimestampTz, chunk.Select(e => e.CreatedAt.UtcDateTime).ToArray()),
                Array("actors", NpgsqlDbType.Text, chunk.Select(e => e.Actor).ToArray()),
                Array("actor_members", NpgsqlDbType.Uuid, chunk.Select(e => e.ActorMemberId).ToArray()),
                Array("verified", NpgsqlDbType.Boolean, chunk.Select(e => e.ActorVerified).ToArray()),
                Array("actions", NpgsqlDbType.Text, chunk.Select(e => e.Action.ToWire()).ToArray()),
                Array("entity_types", NpgsqlDbType.Text, chunk.Select(e => e.EntityType.ToWire()).ToArray()),
                Array("entity_ids", NpgsqlDbType.Text, chunk.Select(e => e.EntityId).ToArray()),
                Array("befores", NpgsqlDbType.Text, chunk.Select(e => e.Before).ToArray()),
                Array("afters", NpgsqlDbType.Text, chunk.Select(e => e.After).ToArray()),
                Array("reverts", NpgsqlDbType.Bigint, chunk.Select(e => e.RevertsEventId is { } r ? newId[r] : (long?)null).ToArray()),
                Array("batches", NpgsqlDbType.Uuid, chunk.Select(e => e.BatchId).ToArray()),
            ];
            await db.Database.ExecuteSqlRawAsync(sql, parameters, ct);
        }

        static NpgsqlParameter Array(string name, NpgsqlDbType type, object value) =>
            new(name, NpgsqlDbType.Array | type) { Value = value };
    }
}
