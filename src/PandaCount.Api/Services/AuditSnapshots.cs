using System.Text.Json;
using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Membro negli snapshot dello storico: senza lo stato di protezione, che ha eventi suoi. I dati di pagamento si
/// scrivono sempre (anche tutti null); in lettura <c>Payment</c> può mancare, perché gli eventi più vecchi non li
/// hanno: in quel caso annullando restano come sono.
/// </summary>
public sealed record MemberSnapshot(Guid Id, string Name, bool IsArchived, DateTimeOffset CreatedAt, MemberPaymentDto? Payment = null);

/// <summary>
/// Gruppo negli snapshot dello storico (eventi dell'amministrazione). La valuta si scrive sempre; in lettura può
/// mancare, perché gli eventi più vecchi non la hanno.
/// </summary>
public sealed record GroupSnapshot(Guid Id, string Name, string? Currency, bool IsArchived);

/// <summary>
/// Snapshot <c>before</c>/<c>after</c> dello storico: costruzione dalle entità e lettura del JSON salvato.
/// I movimenti usano come snapshot <see cref="EntryDto"/> (vedi <see cref="Mapping"/>).
/// </summary>
public static class AuditSnapshots
{
    public static MemberSnapshot Of(Member m) =>
        new(m.Id, m.Name, m.ArchivedAt is not null, m.CreatedAt, new MemberPaymentDto(m.Iban, m.PaypalMe, m.PaymentNote));

    public static GroupSnapshot Of(Group g) => new(g.Id, g.Name, g.Currency, g.ArchivedAt is not null);

    /// <summary>Snapshot come JSON generico (risposte, backup, riepiloghi); null se manca.</summary>
    public static JsonElement? ParseElement(string? json)
    {
        if (json is null) return null;
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    /// <summary>Snapshot di un movimento; null se manca o ha un'altra forma.</summary>
    public static EntryDto? ParseEntry(string? json)
    {
        var dto = Parse<EntryDto>(json);
        return dto is { Shares: not null, Description: not null } && dto.Id != Guid.Empty ? dto : null;
    }

    /// <summary>Snapshot di un membro; null se manca o ha un'altra forma.</summary>
    public static MemberSnapshot? ParseMember(string? json)
    {
        var dto = Parse<MemberSnapshot>(json);
        return dto is { Name.Length: > 0 } && dto.Id != Guid.Empty ? dto : null;
    }

    /// <summary>Snapshot del gruppo; null se manca o ha un'altra forma (es. i riepiloghi di «riporta a una data»).</summary>
    public static GroupSnapshot? ParseGroup(string? json)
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
