using System.Security.Cryptography;
using System.Text;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Stato in memoria dell'unico gruppo: id e token d'accesso corrente.
/// Caricato all'avvio, aggiornato quando il token viene rigenerato.
/// </summary>
public sealed class GroupState
{
    private volatile byte[] _tokenHash = [];

    public Guid GroupId { get; private set; }

    /// <summary>True se il token arriva da <c>Group__AccessToken</c> (non si può rigenerare dall'API).</summary>
    public bool TokenFromEnvironment { get; private set; }

    public void Initialize(Guid groupId, string token, bool fromEnvironment)
    {
        GroupId = groupId;
        TokenFromEnvironment = fromEnvironment;
        SetToken(token);
    }

    public void SetToken(string token) => _tokenHash = SHA256.HashData(Encoding.UTF8.GetBytes(token));

    /// <summary>
    /// Confronto a tempo costante: si confrontano gli hash SHA-256, così anche la
    /// lunghezza del token fornito non influisce sul tempo di risposta.
    /// </summary>
    public bool IsValid(string? candidate)
    {
        if (string.IsNullOrEmpty(candidate)) return false;
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(candidate));
        return CryptographicOperations.FixedTimeEquals(hash, _tokenHash);
    }

    /// <summary>Nuovo token casuale: 32 byte (256 bit) in base64url senza padding.</summary>
    public static string GenerateToken()
    {
        Span<byte> bytes = stackalloc byte[32];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    /// <summary>Un token configurato deve essere base64url con almeno 128 bit (22 caratteri).</summary>
    public static bool IsAcceptableToken(string token) =>
        token.Length is >= 22 and <= 200 && token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
}
