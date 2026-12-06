using System.Text.Json;
using Fido2NetLib;
using Fido2NetLib.Objects;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Passkey (WebAuthn) facoltative per membro, con Fido2NetLib.
/// <list type="bullet">
/// <item>Un membro senza passkey si usa come sempre. La prima passkey di un nome la registra chi arriva per primo
///   (basta il link); se è la persona sbagliata, l'amministrazione azzera le passkey del membro.</item>
/// <item>Con almeno una passkey il membro è protetto: per aggiungerne o toglierne serve la sua sessione verificata.</item>
/// <item>Ogni cerimonia usa una challenge monouso con scadenza; la verifica dell'utente (PIN, impronta, volto)
///   è sempre richiesta.</item>
/// </list>
/// Nei log e nello storico non finiscono mai id delle credenziali, chiavi pubbliche, challenge o cookie.
/// </summary>
public sealed class PasskeyService(
    PandaCountDbContext db,
    PasskeySettings settings,
    PasskeySessionContext session,
    GroupContext group,
    RequestActor actor,
    AuditWriter audit,
    TimeProvider time,
    IHttpContextAccessor httpAccessor,
    ILogger<PasskeyService> logger)
{
    public const int MaxNameLength = 60;
    private const string DefaultName = "Passkey";

    private HttpContext Http => httpAccessor.HttpContext ?? throw new InvalidOperationException("Nessuna richiesta HTTP.");

    public async Task<PasskeyStateDto> GetStateAsync(CancellationToken ct)
    {
        var protectedIds = await db.PasskeyCredentials.AsNoTracking().Select(c => c.MemberId).Distinct().ToListAsync(ct);
        var verified = session.MemberId is { } id && protectedIds.Contains(id) ? session.MemberId : null;
        IReadOnlyList<PasskeyDto> mine = [];
        if (verified is { } memberId)
        {
            var list = await db.PasskeyCredentials.AsNoTracking().Where(c => c.MemberId == memberId)
                .OrderBy(c => c.CreatedAt).ToListAsync(ct);
            mine = list.Select(ToDto).ToList();
        }
        return new PasskeyStateDto(settings.Enabled, protectedIds, verified, verified is null ? null : session.ExpiresAt, mine);
    }

    // --- Registrazione -------------------------------------------------------------------------

    public async Task<PasskeyOptionsDto> BeginRegistrationAsync(PasskeyMemberRequest req, CancellationToken ct)
    {
        EnsureEnabled();
        var member = await LoadMemberAsync(req.MemberId, ct);
        if (member.ArchivedAt is not null)
            throw ApiProblemException.Conflict("Il membro è archiviato: riattivalo prima di proteggerlo con una passkey.");
        var existing = await db.PasskeyCredentials.AsNoTracking().Where(c => c.MemberId == member.Id).ToListAsync(ct);
        EnsureCanRegister(member.Id, existing.Count);

        var options = Fido().RequestNewCredential(new RequestNewCredentialParams
        {
            // L'id utente WebAuthn è l'id del membro: nessun dato personale, stabile tra i dispositivi.
            User = new Fido2User
            {
                Id = member.Id.ToByteArray(),
                Name = $"{member.Name} · {group.GroupName}",
                DisplayName = member.Name,
            },
            // La stessa passkey non si registra due volte sullo stesso autenticatore.
            ExcludeCredentials = existing.Select(Descriptor).ToList(),
            AuthenticatorSelection = new AuthenticatorSelection
            {
                ResidentKey = ResidentKeyRequirement.Preferred,
                UserVerification = UserVerificationRequirement.Required,
            },
            // Nessuna attestazione: non serve sapere marca e modello dell'autenticatore.
            AttestationPreference = AttestationConveyancePreference.None,
        });

        var challenge = await SaveChallengeAsync(member.Id, PasskeyChallenge.Register, options.ToJson(), ct);
        return new PasskeyOptionsDto(challenge.Id, ParseOptions(challenge.OptionsJson));
    }

    public async Task<PasskeyDto> FinishRegistrationAsync(PasskeyRegisterRequest req, CancellationToken ct)
    {
        EnsureEnabled();
        var name = ValidateName(req.Name);
        var challenge = await ConsumeChallengeAsync(req.ChallengeId, PasskeyChallenge.Register, ct);
        var member = await LoadMemberAsync(challenge.MemberId, ct);
        // Di nuovo, a cerimonia conclusa: nel frattempo qualcun altro può aver protetto lo stesso nome.
        var count = await db.PasskeyCredentials.CountAsync(c => c.MemberId == member.Id, ct);
        EnsureCanRegister(member.Id, count);

        var response = Deserialize<AuthenticatorAttestationRawResponse>(req.Credential);
        RegisteredPublicKeyCredential registered;
        try
        {
            registered = await Fido().MakeNewCredentialAsync(new MakeNewCredentialParams
            {
                AttestationResponse = response,
                OriginalOptions = CredentialCreateOptions.FromJson(challenge.OptionsJson),
                // L'id della credenziale deve essere nuovo in tutta l'istanza, non solo nel gruppo.
                IsCredentialIdUniqueToUserCallback = async (args, token) =>
                    !await db.PasskeyCredentials.IgnoreQueryFilters().AnyAsync(c => c.CredentialId == args.CredentialId, token),
            }, ct);
        }
        catch (Fido2VerificationException ex)
        {
            throw VerificationFailed("Registrazione", member.Id, ex);
        }

        var now = time.GetUtcNow();
        var credential = new PasskeyCredential
        {
            Id = Guid.CreateVersion7(),
            GroupId = group.GroupId,
            MemberId = member.Id,
            CredentialId = registered.Id,
            PublicKey = registered.PublicKey,
            SignCount = registered.SignCount,
            Name = name,
            Transports = registered.Transports is { Length: > 0 } t ? string.Join(',', t.Select(x => x.ToString())) : null,
            IsBackupEligible = registered.IsBackupEligible,
            IsBackedUp = registered.IsBackedUp,
            CreatedAt = now,
            LastUsedAt = now,
        };
        db.PasskeyCredentials.Add(credential);

        // Chi ha appena registrato la passkey ha superato la verifica dell'utente: la sessione parte subito.
        var opened = OpenSession(member.Id, credential.Id, IsSecureOrigin(response.Response.ClientDataJson), now);
        ActAs(member);
        audit.Add(AuditAction.PasskeyRegistered, AuditEntityType.Member, member.Id.ToString(), null, Snapshot(member, credential));
        await db.SaveChangesAsync(ct);
        opened.SendCookie();
        logger.LogInformation("Passkey registrata per il membro {MemberId} (in tutto {Count}).", member.Id, count + 1);
        return ToDto(credential);
    }

    // --- Accesso -------------------------------------------------------------------------------

    public async Task<PasskeyOptionsDto> BeginLoginAsync(PasskeyMemberRequest req, CancellationToken ct)
    {
        EnsureEnabled();
        var member = await LoadMemberAsync(req.MemberId, ct);
        var credentials = await db.PasskeyCredentials.AsNoTracking().Where(c => c.MemberId == member.Id).ToListAsync(ct);
        if (credentials.Count == 0)
            throw ApiProblemException.Conflict("Questo nome non è protetto da una passkey: si può scegliere direttamente.");

        var options = Fido().GetAssertionOptions(new GetAssertionOptionsParams
        {
            AllowedCredentials = credentials.Select(Descriptor).ToList(),
            UserVerification = UserVerificationRequirement.Required,
        });
        var challenge = await SaveChallengeAsync(member.Id, PasskeyChallenge.Login, options.ToJson(), ct);
        return new PasskeyOptionsDto(challenge.Id, ParseOptions(challenge.OptionsJson));
    }

    public async Task<PasskeySessionDto> FinishLoginAsync(PasskeyLoginRequest req, CancellationToken ct)
    {
        EnsureEnabled();
        var challenge = await ConsumeChallengeAsync(req.ChallengeId, PasskeyChallenge.Login, ct);
        var response = Deserialize<AuthenticatorAssertionRawResponse>(req.Credential);
        // Solo le credenziali del membro della challenge, nel gruppo del token (filtro globale).
        var credential = await db.PasskeyCredentials
            .FirstOrDefaultAsync(c => c.MemberId == challenge.MemberId && c.CredentialId == response.RawId, ct);
        if (credential is null)
        {
            logger.LogWarning("Accesso con passkey rifiutato per il membro {MemberId}: credenziale sconosciuta.", challenge.MemberId);
            throw NotVerified();
        }

        VerifyAssertionResult result;
        try
        {
            result = await Fido().MakeAssertionAsync(new MakeAssertionParams
            {
                AssertionResponse = response,
                OriginalOptions = AssertionOptions.FromJson(challenge.OptionsJson),
                StoredPublicKey = credential.PublicKey,
                // La libreria rifiuta un contatore che non cresce (autenticatore clonato).
                StoredSignatureCounter = (uint)credential.SignCount,
                IsUserHandleOwnerOfCredentialIdCallback = (args, _) =>
                    Task.FromResult(args.UserHandle.AsSpan().SequenceEqual(credential.MemberId.ToByteArray())),
            }, ct);
        }
        catch (Fido2VerificationException ex)
        {
            throw VerificationFailed("Accesso", challenge.MemberId, ex);
        }

        var now = time.GetUtcNow();
        credential.SignCount = result.SignCount;
        credential.IsBackedUp = result.IsBackedUp;
        credential.LastUsedAt = now;
        await db.PasskeySessions.Where(s => s.ExpiresAt <= now).ExecuteDeleteAsync(ct);
        var opened = OpenSession(credential.MemberId, credential.Id, IsSecureOrigin(response.Response.ClientDataJson), now);
        await db.SaveChangesAsync(ct);
        opened.SendCookie();
        logger.LogInformation("Accesso con passkey riuscito per il membro {MemberId}.", credential.MemberId);
        return new PasskeySessionDto(credential.MemberId, opened.ExpiresAt);
    }

    /// <summary>Chiude la sessione verificata di questo browser (se c'è) e cancella il cookie.</summary>
    public async Task LogoutAsync(CancellationToken ct)
    {
        if (session.SessionId is { } id)
            await db.PasskeySessions.Where(s => s.Id == id).ExecuteDeleteAsync(ct);
        PasskeyCookies.Delete(Http.Response, group.GroupId, settings);
        session.Clear();
    }

    // --- Rimozione e reset ---------------------------------------------------------------------

    /// <summary>Il membro verificato toglie una sua passkey. Tolta l'ultima, il nome non è più protetto.</summary>
    public async Task RemoveAsync(Guid id, CancellationToken ct)
    {
        if (session.MemberId is not { } memberId) throw PasskeyRequired();
        var credential = await db.PasskeyCredentials.FirstOrDefaultAsync(c => c.Id == id && c.MemberId == memberId, ct)
                         ?? throw ApiProblemException.NotFound("Passkey");
        var member = await LoadMemberAsync(memberId, ct);
        var remaining = await db.PasskeyCredentials.CountAsync(c => c.MemberId == memberId && c.Id != id, ct);

        ActAs(member);
        audit.Add(AuditAction.PasskeyRemoved, AuditEntityType.Member, member.Id.ToString(), Snapshot(member, credential), null);
        db.PasskeyCredentials.Remove(credential); // le sessioni aperte con questa passkey spariscono in cascata
        await db.SaveChangesAsync(ct);
        if (remaining == 0)
        {
            await db.PasskeySessions.Where(s => s.MemberId == memberId).ExecuteDeleteAsync(ct);
            PasskeyCookies.Delete(Http.Response, group.GroupId, settings);
        }
        logger.LogInformation("Passkey rimossa dal membro {MemberId} (ne restano {Count}).", memberId, remaining);
    }

    /// <summary>Amministrazione: membri di un gruppo con il numero di passkey.</summary>
    public async Task<IReadOnlyList<AdminMemberDto>> AdminListMembersAsync(Guid groupId, CancellationToken ct)
    {
        if (!await db.Groups.AnyAsync(g => g.Id == groupId, ct)) throw ApiProblemException.NotFound("Gruppo");
        var members = await db.Members.IgnoreQueryFilters().AsNoTracking().Where(m => m.GroupId == groupId).ToListAsync(ct);
        var counts = await db.PasskeyCredentials.IgnoreQueryFilters().Where(c => c.GroupId == groupId)
            .GroupBy(c => c.MemberId).Select(x => new { x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Key, x => x.Count, ct);
        return members.OrderBy(m => m.Name, StringComparer.OrdinalIgnoreCase)
            .Select(m => new AdminMemberDto(m.Id, m.Name, m.ArchivedAt is not null, counts.GetValueOrDefault(m.Id)))
            .ToList();
    }

    /// <summary>
    /// Amministrazione: toglie tutte le passkey di un membro (dispositivo perso, nome reclamato dalla persona
    /// sbagliata). Il nome torna libero come quello di un membro non protetto; le sessioni aperte decadono.
    /// </summary>
    public async Task AdminResetAsync(Guid groupId, Guid memberId, CancellationToken ct)
    {
        var member = await db.Members.IgnoreQueryFilters().AsNoTracking()
                         .FirstOrDefaultAsync(m => m.Id == memberId && m.GroupId == groupId, ct)
                     ?? throw ApiProblemException.NotFound("Membro");
        var count = await db.PasskeyCredentials.IgnoreQueryFilters().CountAsync(c => c.MemberId == memberId, ct);
        if (count == 0) return;

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await db.PasskeyChallenges.IgnoreQueryFilters().Where(c => c.MemberId == memberId).ExecuteDeleteAsync(ct);
        await db.PasskeyCredentials.IgnoreQueryFilters().Where(c => c.MemberId == memberId).ExecuteDeleteAsync(ct); // sessioni in cascata
        await db.PasskeySessions.IgnoreQueryFilters().Where(s => s.MemberId == memberId).ExecuteDeleteAsync(ct);
        audit.AddFor(groupId, AuditAction.PasskeysReset, AuditEntityType.Member, member.Id.ToString(),
            new PasskeyResetSnapshot(member.Id, member.Name, count), null);
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        logger.LogInformation("Amministrazione: azzerate {Count} passkey del membro {MemberId} nel gruppo {GroupId}.", count, memberId, groupId);
    }

    // --- Interni -------------------------------------------------------------------------------

    private Fido2 Fido() => new(settings.ToFido2Configuration());

    private void EnsureEnabled()
    {
        if (!settings.Enabled)
            throw ApiProblemException.Conflict("Le passkey non sono attive su questo server (manca Passkeys__RpId).");
    }

    /// <summary>La prima passkey di un nome la registra chiunque abbia il link; le successive solo il membro verificato.</summary>
    private void EnsureCanRegister(Guid memberId, int existing)
    {
        if (existing > 0 && session.MemberId != memberId) throw PasskeyRequired();
        if (existing >= PasskeySettings.MaxPerMember)
            throw ApiProblemException.Conflict($"Un membro può avere al massimo {PasskeySettings.MaxPerMember} passkey: rimuovine una.");
    }

    private static ApiProblemException PasskeyRequired() => new(StatusCodes.Status403Forbidden,
        "Questo nome è protetto da una passkey: per questa operazione serve la verifica con la passkey.");

    private static ApiProblemException NotVerified() => new(StatusCodes.Status400BadRequest,
        "Verifica della passkey non riuscita. Riprova.");

    private ApiProblemException VerificationFailed(string what, Guid memberId, Fido2VerificationException ex)
    {
        // Il messaggio della libreria dice quale controllo è fallito (origine, challenge, contatore...), senza dati della credenziale.
        logger.LogWarning("{Ceremony} con passkey rifiutata per il membro {MemberId}: {Reason}", what, memberId, ex.Message);
        return NotVerified();
    }

    private async Task<Member> LoadMemberAsync(Guid id, CancellationToken ct) =>
        await db.Members.AsNoTracking().FirstOrDefaultAsync(m => m.Id == id && m.GroupId == group.GroupId, ct)
        ?? throw ApiProblemException.NotFound("Membro");

    private async Task<PasskeyChallenge> SaveChallengeAsync(Guid memberId, string kind, string optionsJson, CancellationToken ct)
    {
        var now = time.GetUtcNow();
        await db.PasskeyChallenges.Where(c => c.ExpiresAt <= now).ExecuteDeleteAsync(ct);
        var challenge = new PasskeyChallenge
        {
            Id = Guid.NewGuid(), // casuale: non deve essere prevedibile
            GroupId = group.GroupId,
            MemberId = memberId,
            Kind = kind,
            OptionsJson = optionsJson,
            CreatedAt = now,
            ExpiresAt = now + settings.ChallengeLifetime,
        };
        db.PasskeyChallenges.Add(challenge);
        await db.SaveChangesAsync(ct);
        return challenge;
    }

    /// <summary>
    /// Prende la challenge e la cancella subito, prima di qualsiasi verifica: una seconda richiesta con lo stesso
    /// id (replay, doppio invio) non la trova più, anche se la prima è fallita.
    /// </summary>
    private async Task<PasskeyChallenge> ConsumeChallengeAsync(Guid id, string kind, CancellationToken ct)
    {
        var now = time.GetUtcNow();
        var challenge = await db.PasskeyChallenges.AsNoTracking().FirstOrDefaultAsync(c => c.Id == id && c.Kind == kind, ct);
        var deleted = challenge is null ? 0 : await db.PasskeyChallenges.Where(c => c.Id == id).ExecuteDeleteAsync(ct);
        if (challenge is null || deleted != 1 || challenge.ExpiresAt <= now)
            throw new ApiProblemException(StatusCodes.Status400BadRequest, "La richiesta è scaduta o è già stata usata. Riprova da capo.");
        return challenge;
    }

    private sealed record OpenedSession(DateTimeOffset ExpiresAt, Action SendCookie);

    /// <summary>Aggiunge la sessione al DbContext; il cookie parte solo dopo il salvataggio.</summary>
    private OpenedSession OpenSession(Guid memberId, Guid credentialId, bool secure, DateTimeOffset now)
    {
        var token = Secrets.GenerateToken();
        var expires = now + settings.SessionLifetime;
        db.PasskeySessions.Add(new PasskeySession
        {
            Id = Guid.CreateVersion7(),
            GroupId = group.GroupId,
            MemberId = memberId,
            CredentialId = credentialId,
            TokenHash = Secrets.Hash(token),
            CreatedAt = now,
            ExpiresAt = expires,
        });
        var response = Http.Response;
        var groupId = group.GroupId;
        return new OpenedSession(expires, () => PasskeyCookies.Append(response, groupId, token, expires, secure));
    }

    /// <summary>
    /// Origine della cerimonia, già verificata dalla libreria contro <c>Passkeys__Origins</c>: in HTTPS il cookie
    /// è <c>__Host-</c> e <c>Secure</c>; solo su <c>http://localhost</c> (sviluppo, test) no.
    /// </summary>
    private static bool IsSecureOrigin(byte[] clientDataJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(clientDataJson);
            return doc.RootElement.TryGetProperty("origin", out var origin)
                   && origin.GetString()?.StartsWith("http://", StringComparison.OrdinalIgnoreCase) != true;
        }
        catch (JsonException)
        {
            return true;
        }
    }

    /// <summary>Da qui in poi lo storico registra il membro, verificato: ha appena usato (o usa) la sua passkey.</summary>
    private void ActAs(Member member)
    {
        actor.MemberId = member.Id;
        actor.Name = member.Name;
        actor.Verified = true;
    }

    private static T Deserialize<T>(JsonElement credential) where T : class
    {
        try
        {
            return credential.Deserialize<T>() ?? throw new JsonException();
        }
        catch (Exception e) when (e is JsonException or NotSupportedException or FormatException or InvalidOperationException)
        {
            throw ApiProblemException.Validation("credential", "La risposta della passkey non è leggibile.");
        }
    }

    private static JsonElement ParseOptions(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private static PublicKeyCredentialDescriptor Descriptor(PasskeyCredential c) => new(
        PublicKeyCredentialType.PublicKey,
        c.CredentialId,
        c.Transports?.Split(',', StringSplitOptions.RemoveEmptyEntries)
            .Select(t => Enum.TryParse<AuthenticatorTransport>(t, out var v) ? v : (AuthenticatorTransport?)null)
            .Where(t => t is not null).Select(t => t!.Value).ToArray());

    private static string ValidateName(string? name)
    {
        var trimmed = name?.Trim() ?? "";
        if (trimmed.Length == 0) return DefaultName;
        if (trimmed.Length > MaxNameLength)
            throw ApiProblemException.Validation("name", $"Il nome della passkey può avere al massimo {MaxNameLength} caratteri.");
        if (!Limits.IsCleanText(trimmed))
            throw ApiProblemException.Validation("name", "Il nome della passkey contiene caratteri non ammessi.");
        return trimmed;
    }

    private static PasskeyDto ToDto(PasskeyCredential c) => new(c.Id, c.Name, c.CreatedAt, c.LastUsedAt, c.IsBackedUp);

    /// <summary>Nello storico: il nome del membro e l'etichetta della passkey, nient'altro.</summary>
    private static PasskeySnapshot Snapshot(Member m, PasskeyCredential c) => new(m.Id, m.Name, c.Name);

    private sealed record PasskeySnapshot(Guid Id, string Name, string Passkey);

    private sealed record PasskeyResetSnapshot(Guid Id, string Name, int Passkeys);
}
