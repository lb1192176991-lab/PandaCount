namespace PandaCount.Shared;

// Dati di pagamento di un membro: dove mandargli i soldi di un rimborso. Tutti facoltativi; li vede (e li modifica)
// chiunque abbia il link del gruppo, come il nome.

/// <summary>
/// Dati di pagamento di un membro. <c>Iban</c> è normalizzato (senza spazi, maiuscolo), <c>PaypalMe</c> è solo il nome
/// del link PayPal.me (es. <c>mariorossi</c> per <c>https://paypal.me/mariorossi</c>), <c>Note</c> è un testo libero
/// (es. «Satispay: 333 1234567»). I campi null non sono indicati.
/// </summary>
public sealed record MemberPaymentDto(string? Iban = null, string? PaypalMe = null, string? Note = null);

/// <summary>Esito della validazione di un dato di pagamento: il valore normalizzato (null = vuoto) oppure l'errore.</summary>
public readonly record struct PaymentFieldResult(string? Value, string? Error)
{
    public bool IsValid => Error is null;
}

/// <summary>
/// Validazione e normalizzazione dei dati di pagamento, comune ad API e ripristino dei backup. Il frontend replica
/// le stesse regole in <c>web/src/app/core/domain/payment.ts</c>.
/// </summary>
public static class PaymentDetails
{
    /// <summary>Lunghezza massima di un IBAN (standard ISO 13616).</summary>
    public const int MaxIbanLength = 34;

    /// <summary>Lunghezza minima di un IBAN (Norvegia: 15).</summary>
    public const int MinIbanLength = 15;

    /// <summary>Lunghezza massima del nome di un link PayPal.me (lettere e cifre).</summary>
    public const int MaxPaypalMeLength = 20;

    /// <summary>Lunghezza massima della nota (testo libero a riga singola).</summary>
    public const int MaxNoteLength = 200;

    /// <summary>Nessun dato indicato.</summary>
    public static bool IsEmpty(MemberPaymentDto p) => p.Iban is null && p.PaypalMe is null && p.Note is null;

    /// <summary>IBAN senza spazi e in maiuscolo. Non controlla la validità.</summary>
    public static string NormalizeIban(string iban) =>
        string.Concat(iban.Where(c => !char.IsWhiteSpace(c))).ToUpperInvariant();

    /// <summary>
    /// IBAN valido: due lettere del paese, due cifre di controllo, da 11 a 30 lettere o cifre, e il controllo
    /// modulo 97 (ISO 7064) che vale 1. Il testo deve essere già normalizzato.
    /// </summary>
    public static bool IsValidIban(string iban)
    {
        if (iban.Length is < MinIbanLength or > MaxIbanLength) return false;
        if (!char.IsAsciiLetterUpper(iban[0]) || !char.IsAsciiLetterUpper(iban[1])) return false;
        if (!char.IsAsciiDigit(iban[2]) || !char.IsAsciiDigit(iban[3])) return false;
        if (!iban.All(c => char.IsAsciiDigit(c) || char.IsAsciiLetterUpper(c))) return false;

        // Le prime quattro in fondo, ogni lettera diventa un numero (A = 10 … Z = 35): il resto modulo 97 deve essere 1.
        var rearranged = iban[4..] + iban[..4];
        var remainder = 0;
        foreach (var c in rearranged)
        {
            var value = char.IsAsciiDigit(c) ? c - '0' : c - 'A' + 10;
            remainder = (remainder * (value < 10 ? 10 : 100) + value) % 97;
        }
        return remainder == 1;
    }

    public static PaymentFieldResult ValidateIban(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return new(null, null);
        if (text.Length > 64 || !Limits.IsCleanText(text)) return new(null, "L'IBAN contiene caratteri non ammessi.");
        var iban = NormalizeIban(text);
        if (iban.Length is < MinIbanLength or > MaxIbanLength)
            return new(null, $"L'IBAN deve avere da {MinIbanLength} a {MaxIbanLength} caratteri (spazi esclusi).");
        return IsValidIban(iban)
            ? new(iban, null)
            : new(null, "L'IBAN non è valido: controlla di averlo copiato per intero e senza errori.");
    }

    /// <summary>
    /// Nome del link PayPal.me: accetta anche il link intero (<c>https://paypal.me/nome</c>, <c>paypal.me/nome</c>)
    /// o <c>@nome</c> e ne tiene solo il nome. Lettere e cifre, al massimo 20.
    /// </summary>
    public static PaymentFieldResult ValidatePaypalMe(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return new(null, null);
        var name = text.Trim();
        foreach (var prefix in (string[])["https://", "http://", "www.", "paypal.me/", "@"])
            if (name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) name = name[prefix.Length..];
        name = name.TrimEnd('/');
        if (name.Length == 0 || name.Length > MaxPaypalMeLength || !name.All(char.IsAsciiLetterOrDigit))
            return new(null, $"Il nome PayPal.me può avere solo lettere e cifre, al massimo {MaxPaypalMeLength} (es. «mariorossi» per paypal.me/mariorossi).");
        return new(name, null);
    }

    public static PaymentFieldResult ValidateNote(string? text)
    {
        var note = text?.Trim() ?? "";
        if (note.Length == 0) return new(null, null);
        if (note.Length > MaxNoteLength) return new(null, $"La nota può avere al massimo {MaxNoteLength} caratteri.");
        return Limits.IsCleanText(note) ? new(note, null) : new(null, "La nota contiene caratteri non ammessi (va su una riga sola).");
    }
}
