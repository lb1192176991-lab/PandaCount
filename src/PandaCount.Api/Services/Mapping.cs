using System.Globalization;
using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public static class Mapping
{
    public static MemberDto ToDto(Member m, bool isProtected) => new(m.Id, m.Name, m.ArchivedAt is not null, m.CreatedAt, isProtected);

    /// <summary>Membro negli snapshot dello storico: senza lo stato di protezione, che ha eventi suoi.</summary>
    public static MemberSnapshot ToSnapshot(Member m) => new(m.Id, m.Name, m.ArchivedAt is not null, m.CreatedAt);

    /// <summary>Converte un movimento; i nomi dei membri arrivano dalle navigazioni o dal dizionario passato.</summary>
    public static EntryDto ToDto(Entry e, IReadOnlyDictionary<Guid, Member>? members = null)
    {
        // Il dizionario, se c'è, vince sulle navigazioni; una navigazione che punta a un altro id non vale.
        string NameOf(Guid id, Member? nav) =>
            members is not null && members.TryGetValue(id, out var m) ? m.Name
            : nav is not null && nav.Id == id ? nav.Name
            : "";

        return new EntryDto(
            e.Id,
            e.Date,
            e.Type,
            e.Description,
            e.Category,
            e.PaidById,
            NameOf(e.PaidById, e.PaidBy),
            e.TotalCents,
            e.Shares.Select(s => new EntryShareDto(s.MemberId, NameOf(s.MemberId, s.Member), s.AmountCents, s.OriginalAmountCents)).ToList(),
            e.CreatedAt,
            e.UpdatedAt,
            e.DeletedAt,
            e.Version,
            e.OriginalCurrency,
            e.OriginalTotalCents,
            Money.NormalizeRate(e.ExchangeRate));
    }
}

public sealed record MemberSnapshot(Guid Id, string Name, bool IsArchived, DateTimeOffset CreatedAt);

/// <summary>Conversioni tra centesimi interi ed euro decimali (mai double).</summary>
public static class Money
{
    // Formato it-IT costruito a mano: funziona anche con la globalizzazione invariante del container.
    private static readonly NumberFormatInfo Italian = new()
    {
        NumberDecimalSeparator = ",",
        NumberGroupSeparator = ".",
        NegativeSign = "-",
    };

    private const decimal MaxConvertible = long.MaxValue / 100;

    /// <summary>Euro decimali → centesimi. Fallisce se ci sono più di due decimali.</summary>
    public static bool TryToCents(decimal amount, out long cents)
    {
        cents = 0;
        // Controllo dell'ordine di grandezza PRIMA della moltiplicazione: amount * 100m può andare in overflow.
        if (amount > MaxConvertible || amount < -MaxConvertible) return false;
        var scaled = checked(amount * 100m);
        if (scaled != decimal.Truncate(scaled)) return false;
        cents = checked((long)scaled);
        return true;
    }

    public static decimal ToDecimal(long cents) => cents / 100m;

    /// <summary>
    /// Cambio senza zeri finali (0.92000000 → 0.92): il database restituisce sempre 8 decimali, e così risposta,
    /// snapshot dello storico ed export non dipendono da dove arriva il valore.
    /// </summary>
    public static decimal NormalizeRate(decimal rate) => rate / 1.000000000000000000000000000000000m;

    public static decimal? NormalizeRate(decimal? rate) => rate is { } r ? NormalizeRate(r) : null;

    /// <summary>Cambio per CSV italiano, es. "0,92".</summary>
    public static string FormatRateCsv(decimal rate) => NormalizeRate(rate).ToString("0.########", Italian);

    /// <summary>Importo con il codice della valuta, es. "12,50 USD" (per i messaggi d'errore dei movimenti in valuta estera).</summary>
    public static string Format(long cents, string? currency) =>
        currency is null ? Format(cents) : FormatPlain(cents) + " " + currency;

    /// <summary>Formato italiano senza simbolo, es. "1.234,50".</summary>
    public static string FormatPlain(long cents) => ToDecimal(cents).ToString("#,##0.00", Italian);

    /// <summary>Formato per CSV italiano, senza separatore delle migliaia, es. "1234,50".</summary>
    public static string FormatCsv(long cents) => ToDecimal(cents).ToString("0.00", Italian);

    /// <summary>Formato italiano con simbolo, es. "12,50 €" (per i messaggi d'errore).</summary>
    public static string Format(long cents) => FormatPlain(cents) + " €";
}
