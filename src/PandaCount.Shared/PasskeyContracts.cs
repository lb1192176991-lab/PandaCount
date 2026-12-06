using System.Text.Json;

namespace PandaCount.Shared;

// Contratti delle passkey (WebAuthn) facoltative per membro: /api/passkeys/* e reset dall'amministrazione.
// Le opzioni e le risposte delle cerimonie WebAuthn viaggiano nel formato JSON standard del browser
// (PublicKeyCredential.parseCreationOptionsFromJSON / parseRequestOptionsFromJSON / toJSON).

/// <summary>Una passkey del membro verificato. Niente id della credenziale né chiave pubblica.</summary>
public sealed record PasskeyDto(Guid Id, string Name, DateTimeOffset CreatedAt, DateTimeOffset? LastUsedAt, bool IsBackedUp);

/// <summary>
/// Stato delle passkey nel gruppo. <c>Enabled</c> è false se il server non ha <c>Passkeys__RpId</c>: in quel caso
/// non si possono registrare né usare passkey. <c>VerifiedMemberId</c> è il membro della sessione verificata di
/// questo browser (cookie), se c'è; <c>Passkeys</c> sono le sue passkey.
/// </summary>
public sealed record PasskeyStateDto(
    bool Enabled,
    IReadOnlyList<Guid> ProtectedMemberIds,
    Guid? VerifiedMemberId,
    DateTimeOffset? SessionExpiresAt,
    IReadOnlyList<PasskeyDto> Passkeys);

/// <summary>Avvio di una cerimonia (registrazione o accesso) per un membro.</summary>
public sealed record PasskeyMemberRequest(Guid MemberId);

/// <summary>
/// Opzioni da passare al browser. <c>ChallengeId</c> va rimandato nella richiesta che conclude la cerimonia:
/// vale una volta sola e scade dopo pochi minuti.
/// </summary>
public sealed record PasskeyOptionsDto(Guid ChallengeId, JsonElement Options);

/// <summary>Conclusione della registrazione: <c>Credential</c> è <c>PublicKeyCredential.toJSON()</c>.</summary>
public sealed record PasskeyRegisterRequest(Guid ChallengeId, JsonElement Credential, string? Name = null);

/// <summary>Conclusione dell'accesso: <c>Credential</c> è <c>PublicKeyCredential.toJSON()</c>.</summary>
public sealed record PasskeyLoginRequest(Guid ChallengeId, JsonElement Credential);

/// <summary>Sessione verificata appena aperta (il cookie è nella stessa risposta).</summary>
public sealed record PasskeySessionDto(Guid MemberId, DateTimeOffset ExpiresAt);

/// <summary>Membro visto dall'amministrazione, con il numero di passkey registrate.</summary>
public sealed record AdminMemberDto(Guid Id, string Name, bool IsArchived, int PasskeyCount);
