using System.Security.Cryptography;
using System.Text;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Gruppo della richiesta corrente, ricavato dall'hash del token Bearer.
/// Vuoto (Guid.Empty) per le richieste senza gruppo: il filtro globale del DbContext non restituisce nulla.
/// </summary>
public sealed class GroupContext
{
    public Guid GroupId { get; private set; }
    public string GroupName { get; private set; } = "";
    public bool IsArchived { get; private set; }
    public bool HasGroup => GroupId != Guid.Empty;

    public void Set(Guid groupId, string name, bool isArchived)
    {
        GroupId = groupId;
        GroupName = name;
        IsArchived = isArchived;
    }
}

/// <summary>Generazione, hash e confronto dei segreti (token dei gruppi e token admin).</summary>
public static class Secrets
{
    /// <summary>Byte casuali di un token di gruppo: 32 byte = 256 bit da CSPRNG.</summary>
    public const int TokenBytes = 32;

    /// <summary>Lunghezza in base64url senza padding di un token da 32 byte.</summary>
    public const int TokenLength = 43;

    public const int MinAdminTokenLength = 32;

    public static string GenerateToken()
    {
        Span<byte> bytes = stackalloc byte[TokenBytes];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    public static byte[] Hash(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token));

    /// <summary>Forma valida di un token di gruppo (evita query inutili per input palesemente sbagliati).</summary>
    public static bool LooksLikeGroupToken(string? token) =>
        token is { Length: TokenLength } && token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    /// <summary>
    /// Confronto a tempo costante tramite gli hash SHA-256: né il contenuto né la lunghezza
    /// del valore ricevuto influiscono sul tempo di risposta.
    /// </summary>
    public static bool FixedTimeEquals(string? candidate, string expected)
    {
        if (candidate is null) return false;
        return CryptographicOperations.FixedTimeEquals(Hash(candidate), Hash(expected));
    }

    public static string? ReadBearer(HttpRequest request)
    {
        const string prefix = "Bearer ";
        var header = request.Headers.Authorization.ToString();
        return header.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? header[prefix.Length..].Trim() : null;
    }
}
