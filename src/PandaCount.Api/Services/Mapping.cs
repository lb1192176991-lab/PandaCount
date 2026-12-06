using System.Globalization;
using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public static class Mapping
{
    public static MemberDto ToDto(Member m) => new(m.Id, m.Name, m.ArchivedAt is not null, m.CreatedAt);

    /// <summary>Converte un movimento; i nomi dei membri arrivano dalle navigazioni o dal dizionario passato.</summary>
    public static EntryDto ToDto(Entry e, IReadOnlyDictionary<Guid, Member>? members = null)
    {
        string NameOf(Guid id, Member? nav) => nav?.Name ?? (members is not null && members.TryGetValue(id, out var m) ? m.Name : "");

        return new EntryDto(
            e.Id,
            e.Date,
            e.Type,
            e.Description,
            e.Category,
            e.PaidById,
            NameOf(e.PaidById, e.PaidBy),
            e.TotalCents,
            e.Shares.Select(s => new EntryShareDto(s.MemberId, NameOf(s.MemberId, s.Member), s.AmountCents)).ToList(),
            e.CreatedAt,
            e.UpdatedAt,
            e.DeletedAt);
    }
}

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

    /// <summary>Euro decimali → centesimi. Fallisce se ci sono più di due decimali.</summary>
    public static bool TryToCents(decimal amount, out long cents)
    {
        var scaled = amount * 100m;
        if (scaled != decimal.Truncate(scaled) || scaled > long.MaxValue || scaled < long.MinValue)
        {
            cents = 0;
            return false;
        }
        cents = (long)scaled;
        return true;
    }

    public static decimal ToDecimal(long cents) => cents / 100m;

    /// <summary>Formato italiano senza simbolo, es. "1.234,50".</summary>
    public static string FormatPlain(long cents) => ToDecimal(cents).ToString("#,##0.00", Italian);

    /// <summary>Formato per CSV italiano, senza separatore delle migliaia, es. "1234,50".</summary>
    public static string FormatCsv(long cents) => ToDecimal(cents).ToString("0.00", Italian);

    /// <summary>Formato italiano con simbolo, es. "12,50 €" (per i messaggi d'errore).</summary>
    public static string Format(long cents) => FormatPlain(cents) + " €";
}
