using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Protezione facoltativa del nome con una chiave segreta salvata sul dispositivo.
/// <list type="bullet">
/// <item>La chiave la genera il dispositivo (256 bit) e arriva in un header; qui se ne salva solo l'hash SHA-256.</item>
/// <item>Un membro senza chiavi si usa come sempre. La prima chiave di un nome la registra chi arriva per primo
///   (basta il link del gruppo); se è la persona sbagliata, l'amministrazione azzera le chiavi del membro.</item>
/// <item>Con almeno una chiave di dispositivo il nome è protetto: per aggiungere o togliere chiavi serve una chiave
///   valida di quel membro.</item>
/// <item>Per un altro dispositivo si crea la chiave di un link personale: vale una volta sola, scade, e serve
///   soltanto a far registrare al dispositivo che apre il link una chiave tutta sua.</item>
/// </list>
/// Nei log e nello storico non finiscono mai né le chiavi né i loro hash.
/// </summary>
public sealed class MemberKeyService(
    PandaCountDbContext db,
    GroupContext group,
    RequestActor actor,
    AuditWriter audit,
    FailedAccessLimiter limiter,
    TimeProvider time,
    ILogger<MemberKeyService> logger)
{
    /// <summary>Dispositivi massimi per membro.</summary>
    public const int MaxDeviceKeys = 10;

    /// <summary>Link personali non ancora usati, per membro.</summary>
    public const int MaxPendingLinks = 5;

    public const int MaxLabelLength = 60;

    /// <summary>Validità di un link personale non usato.</summary>
    public static readonly TimeSpan LinkLifetime = TimeSpan.FromDays(7);

    /// <summary>L'ultimo uso di una chiave si aggiorna al massimo una volta in questo intervallo.</summary>
    public static readonly TimeSpan LastUsedGranularity = TimeSpan.FromHours(1);

    /// <summary>Id dei membri del gruppo con il nome protetto.</summary>
    public async Task<HashSet<Guid>> ProtectedMemberIdsAsync(CancellationToken ct) =>
        (await db.MemberKeys.AsNoTracking()
            .Where(k => k.GroupId == group.GroupId && k.Kind == MemberKeyKind.Device)
            .Select(k => k.MemberId).Distinct().ToListAsync(ct)).ToHashSet();

    public Task<bool> IsProtectedAsync(Guid memberId, CancellationToken ct) =>
        db.MemberKeys.AnyAsync(k => k.GroupId == group.GroupId && k.MemberId == memberId && k.Kind == MemberKeyKind.Device, ct);

    /// <summary>La richiesta ha presentato una chiave valida di questo membro.</summary>
    public bool IsVerifiedAs(Guid memberId) => actor.Verified && actor.MemberId == memberId;

    /// <summary>
    /// Un membro protetto lo rinomina, archivia o elimina, e ne cambia i dati di pagamento, solo chi ne ha la chiave. L'amministrazione può
    /// azzerare le chiavi: da quel momento il membro torna modificabile da chiunque abbia il link.
    /// </summary>
    public async Task EnsureCanManageAsync(Guid memberId, CancellationToken ct)
    {
        if (IsVerifiedAs(memberId) || !await IsProtectedAsync(memberId, ct)) return;
        throw Forbidden(ProblemCodes.MemberProtected,
            "Questo nome è protetto: può rinominarlo, archiviarlo, eliminarlo o cambiarne i dati di pagamento solo chi lo usa. In alternativa l'amministrazione può azzerare la protezione.");
    }

    /// <summary>Le chiavi del membro: le vede solo chi ne ha presentata una valida. Un membro non protetto non ne ha.</summary>
    public async Task<IReadOnlyList<MemberKeyDto>> ListAsync(Guid memberId, CancellationToken ct)
    {
        await LoadMemberAsync(memberId, ct);
        var now = time.GetUtcNow();
        var keys = await db.MemberKeys.AsNoTracking().Where(k => k.MemberId == memberId).OrderBy(k => k.CreatedAt).ToListAsync(ct);
        if (keys.All(k => k.Kind != MemberKeyKind.Device)) return [];
        if (!IsVerifiedAs(memberId))
            throw Forbidden(ProblemCodes.MemberKeyRequired, "Questo nome è protetto: le sue chiavi le vede solo chi lo usa.");
        return keys.Where(k => !IsExpired(k, now)).Select(ToDto).ToList();
    }

    /// <summary>
    /// Registra una chiave per il membro. <paramref name="newKey"/> è la chiave nuova (header
    /// <c>X-PandaCount-New-Member-Key</c>); <paramref name="presentedKey"/> è l'eventuale chiave di un link
    /// personale (header <c>X-PandaCount-Member-Key</c>, senza <c>X-PandaCount-Member</c>).
    /// </summary>
    public async Task<(MemberKeyDto Key, bool Created)> RegisterAsync(
        Guid memberId, RegisterMemberKeyRequest req, string? newKey, string? presentedKey, HttpContext http, CancellationToken ct)
    {
        if (!Secrets.LooksLikeGroupToken(newKey))
            throw ApiProblemException.Validation("newKey",
                $"La chiave nuova va nell'header {PandaCountHeaders.NewMemberKey}: {Secrets.TokenLength} caratteri base64url (256 bit casuali).");
        var label = ValidateLabel(req.Label);
        var newHash = Secrets.Hash(newKey!);
        var now = time.GetUtcNow();

        // I link personali scaduti si eliminano subito (fuori dalla transazione: restano eliminati anche se poi si rifiuta).
        await db.MemberKeys.Where(k => k.MemberId == memberId && k.ExpiresAt != null && k.ExpiresAt <= now).ExecuteDeleteAsync(ct);

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // Blocca la riga del membro: due "primi arrivati" contemporanei non possono proteggere entrambi lo stesso nome.
        await db.Database.ExecuteSqlInterpolatedAsync($"SELECT 1 FROM members WHERE id = {memberId} AND group_id = {group.GroupId} FOR UPDATE", ct);
        var member = await LoadMemberAsync(memberId, ct);
        var keys = await db.MemberKeys.Where(k => k.MemberId == memberId && (k.ExpiresAt == null || k.ExpiresAt > now)).ToListAsync(ct);
        var devices = keys.Where(k => k.Kind == MemberKeyKind.Device).ToList();
        var links = keys.Where(k => k.Kind == MemberKeyKind.Link).ToList();

        // La stessa chiave è già registrata (richiesta ripetuta dopo una risposta persa): chi la presenta la possiede già.
        var same = keys.FirstOrDefault(k => k.Kind == req.Kind && CryptographicOperations.FixedTimeEquals(k.KeyHash, newHash));
        if (same is not null && (req.Kind == MemberKeyKind.Device || IsVerifiedAs(memberId)))
            return (ToDto(same), false);

        MemberKey? usedLink = null;
        if (devices.Count == 0)
        {
            // Nome non protetto: il primo che arriva con il link del gruppo lo protegge.
            if (req.Kind != MemberKeyKind.Device)
                throw ApiProblemException.Conflict("Il nome non è protetto: prima va protetto su questo dispositivo.");
            if (member.ArchivedAt is not null)
                throw ApiProblemException.Conflict("Il membro è archiviato: riattivalo prima di proteggere il nome.");
        }
        else if (!IsVerifiedAs(memberId))
        {
            // Nome protetto e nessuna chiave di dispositivo valida: resta solo la chiave di un link personale.
            // La chiave in X-PandaCount-Member-Key è quella di un link solo se la richiesta non dichiara un membro:
            // altrimenti è la chiave di dispositivo di quel membro, già controllata all'ingresso.
            var linkKey = actor.MemberId is null ? presentedKey : null;
            usedLink = FindLink(links, linkKey);
            if (usedLink is null)
                throw Reject(http, memberId, linkKey);
            if (req.Kind != MemberKeyKind.Device)
                throw Forbidden(ProblemCodes.MemberKeyRequired, "Un link personale si crea solo da un dispositivo che ha già la chiave di questo nome.");
        }

        if (req.Kind == MemberKeyKind.Device && devices.Count >= MaxDeviceKeys)
            throw ApiProblemException.Conflict($"Questo nome è già protetto su {MaxDeviceKeys} dispositivi: toglierne uno prima di aggiungerne un altro.");
        if (req.Kind == MemberKeyKind.Link && links.Count >= MaxPendingLinks)
            throw ApiProblemException.Conflict($"Ci sono già {MaxPendingLinks} link personali non ancora usati: aspetta che scadano o eliminane uno.");
        if (keys.Any(k => CryptographicOperations.FixedTimeEquals(k.KeyHash, newHash)))
            throw ApiProblemException.Validation("newKey", "Questa chiave è già in uso: generane una nuova.");

        var key = new MemberKey
        {
            Id = Guid.CreateVersion7(),
            GroupId = group.GroupId,
            MemberId = memberId,
            KeyHash = newHash,
            Kind = req.Kind,
            Label = label,
            CreatedAt = now,
            LastUsedAt = req.Kind == MemberKeyKind.Device ? now : null,
            ExpiresAt = req.Kind == MemberKeyKind.Link ? now + LinkLifetime : null,
        };
        db.MemberKeys.Add(key);
        if (usedLink is not null) db.MemberKeys.Remove(usedLink); // il link personale vale una volta sola

        if (req.Kind == MemberKeyKind.Device)
        {
            // Chi registra la chiave la possiede: da qui in poi lo storico registra il membro, verificato.
            actor.MemberId = member.Id;
            actor.Name = member.Name;
            actor.Verified = true;
            actor.KeyId ??= key.Id; // se la richiesta aveva già una chiave valida, "questo dispositivo" resta quello
            audit.Add(AuditAction.MemberKeyAdded, AuditEntityType.Member, member.Id.ToString(), null,
                new KeySnapshot(member.Id, member.Name, label, devices.Count + 1, usedLink is not null));
        }
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);

        if (req.Kind == MemberKeyKind.Device)
            logger.LogInformation("Chiave di dispositivo registrata per il membro {MemberId} (in tutto {Count}, da link personale: {ViaLink}).",
                member.Id, devices.Count + 1, usedLink is not null);
        else
            logger.LogInformation("Link personale creato per il membro {MemberId}.", member.Id);
        return (ToDto(key), true);
    }

    /// <summary>Il membro toglie una sua chiave (dispositivo o link personale). Tolto l'ultimo dispositivo, il nome non è più protetto.</summary>
    public async Task RemoveAsync(Guid memberId, Guid keyId, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await db.Database.ExecuteSqlInterpolatedAsync($"SELECT 1 FROM members WHERE id = {memberId} AND group_id = {group.GroupId} FOR UPDATE", ct);
        var member = await LoadMemberAsync(memberId, ct);
        var keys = await db.MemberKeys.Where(k => k.MemberId == memberId).ToListAsync(ct);
        if (keys.Any(k => k.Kind == MemberKeyKind.Device) && !IsVerifiedAs(memberId))
            throw Forbidden(ProblemCodes.MemberKeyRequired, "Questo nome è protetto: le sue chiavi le toglie solo chi lo usa.");
        var key = keys.FirstOrDefault(k => k.Id == keyId) ?? throw ApiProblemException.NotFound("Chiave");

        db.MemberKeys.Remove(key);
        if (key.Kind == MemberKeyKind.Device)
        {
            var remaining = keys.Count(k => k.Kind == MemberKeyKind.Device) - 1;
            // Senza dispositivi il nome non è più protetto: i link personali in sospeso non servono più.
            if (remaining == 0) db.MemberKeys.RemoveRange(keys.Where(k => k.Kind == MemberKeyKind.Link));
            audit.Add(AuditAction.MemberKeyRemoved, AuditEntityType.Member, member.Id.ToString(),
                new KeySnapshot(member.Id, member.Name, key.Label, remaining + 1, false), new KeySnapshot(member.Id, member.Name, null, remaining, false));
        }
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        logger.LogInformation("Chiave ({Kind}) rimossa per il membro {MemberId}.", key.Kind.ToWire(), member.Id);
    }

    // --- Amministrazione -----------------------------------------------------------------------

    public async Task<IReadOnlyList<AdminMemberDto>> AdminListMembersAsync(Guid groupId, CancellationToken ct)
    {
        if (!await db.Groups.AnyAsync(g => g.Id == groupId, ct)) throw ApiProblemException.NotFound("Gruppo");
        var members = await db.Members.IgnoreQueryFilters().AsNoTracking().Where(m => m.GroupId == groupId).ToListAsync(ct);
        var counts = await db.MemberKeys.IgnoreQueryFilters().Where(k => k.GroupId == groupId && k.Kind == MemberKeyKind.Device)
            .GroupBy(k => k.MemberId).Select(x => new { x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Key, x => x.Count, ct);
        return members.OrderBy(m => m.Name, StringComparer.OrdinalIgnoreCase)
            .Select(m => new AdminMemberDto(m.Id, m.Name, m.ArchivedAt is not null, counts.GetValueOrDefault(m.Id)))
            .ToList();
    }

    /// <summary>Azzera tutte le chiavi di un membro (dispositivo perso, nome protetto dalla persona sbagliata).</summary>
    public async Task AdminResetAsync(Guid groupId, Guid memberId, CancellationToken ct)
    {
        var member = await db.Members.IgnoreQueryFilters().AsNoTracking().FirstOrDefaultAsync(m => m.Id == memberId && m.GroupId == groupId, ct)
                     ?? throw ApiProblemException.NotFound("Membro");
        var keys = await db.MemberKeys.IgnoreQueryFilters().Where(k => k.MemberId == memberId && k.GroupId == groupId).ToListAsync(ct);
        if (keys.Count == 0) return;
        var devices = keys.Count(k => k.Kind == MemberKeyKind.Device);
        db.MemberKeys.RemoveRange(keys);
        audit.AddFor(groupId, AuditAction.MemberKeysReset, AuditEntityType.Member, member.Id.ToString(),
            new KeySnapshot(member.Id, member.Name, null, devices, false), new KeySnapshot(member.Id, member.Name, null, 0, false));
        await db.SaveChangesAsync(ct);
        logger.LogInformation("Amministrazione: azzerate le chiavi del membro {MemberId} del gruppo {GroupId} ({Count} dispositivi).",
            memberId, groupId, devices);
    }

    // --- Dettagli ------------------------------------------------------------------------------

    private MemberKey? FindLink(List<MemberKey> links, string? presented)
    {
        if (!Secrets.LooksLikeGroupToken(presented)) return null;
        var hash = Secrets.Hash(presented!);
        MemberKey? found = null;
        // Si confrontano tutte, a tempo costante: il tempo di risposta non dice quale (o se una) corrisponde.
        foreach (var k in links)
            if (CryptographicOperations.FixedTimeEquals(k.KeyHash, hash)) found = k;
        return found;
    }

    /// <summary>403 per una registrazione senza titolo; una chiave sbagliata conta tra i tentativi falliti (429 oltre il limite).</summary>
    private ApiProblemException Reject(HttpContext http, Guid memberId, string? presented)
    {
        if (string.IsNullOrEmpty(presented))
            return Forbidden(ProblemCodes.MemberKeyRequired,
                "Questo nome è già protetto: aprilo dal link personale o chiedi all'amministrazione di azzerarlo.");

        logger.LogWarning("Link personale rifiutato per il membro {MemberId} da {RemoteIp}: chiave non valida, già usata o scaduta.",
            memberId, http.Connection.RemoteIpAddress?.ToString() ?? "sconosciuto");
        if (!limiter.TryRegisterFailure(FailedAccessLimiter.PartitionKey(http.Connection.RemoteIpAddress), out var retryAfter))
            return new ApiProblemException(StatusCodes.Status429TooManyRequests,
                "Troppi tentativi con una chiave non valida. Riprova tra un minuto.", retryAfter: retryAfter);
        return Forbidden(ProblemCodes.MemberKeyInvalid,
            "Questo link personale è già stato usato o è scaduto: fattene dare uno nuovo.");
    }

    private static ApiProblemException Forbidden(string code, string title) =>
        new(StatusCodes.Status403Forbidden, title, code: code);

    private async Task<Member> LoadMemberAsync(Guid id, CancellationToken ct) =>
        await db.Members.AsNoTracking().FirstOrDefaultAsync(m => m.Id == id && m.GroupId == group.GroupId, ct)
        ?? throw ApiProblemException.NotFound("Membro");

    private static bool IsExpired(MemberKey k, DateTimeOffset now) => k.ExpiresAt is { } e && e <= now;

    private static string? ValidateLabel(string? label)
    {
        var trimmed = label?.Trim() ?? "";
        if (trimmed.Length == 0) return null;
        if (trimmed.Length > MaxLabelLength)
            throw ApiProblemException.Validation("label", $"Il nome del dispositivo può avere al massimo {MaxLabelLength} caratteri.");
        if (!Limits.IsCleanText(trimmed))
            throw ApiProblemException.Validation("label", "Il nome del dispositivo contiene caratteri non ammessi.");
        return trimmed;
    }

    private MemberKeyDto ToDto(MemberKey k) =>
        new(k.Id, k.Kind, k.Label, k.CreatedAt, k.LastUsedAt, k.ExpiresAt, actor.KeyId == k.Id);

    /// <summary>Nello storico: il nome del membro, l'etichetta del dispositivo e quanti dispositivi restano. Mai chiavi o hash.</summary>
    private sealed record KeySnapshot(Guid Id, string Name, string? Device, int Devices, bool ViaLink);
}
