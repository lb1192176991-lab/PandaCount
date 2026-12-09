using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public static class Mapping
{
    public static MemberDto ToDto(Member m, bool isProtected) =>
        new(m.Id, m.Name, m.ArchivedAt is not null, m.CreatedAt, isProtected, PaymentOf(m));

    /// <summary>Dati di pagamento del membro; null se non ne ha nessuno.</summary>
    public static MemberPaymentDto? PaymentOf(Member m)
    {
        var payment = new MemberPaymentDto(m.Iban, m.PaypalMe, m.PaymentNote);
        return PaymentDetails.IsEmpty(payment) ? null : payment;
    }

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

    /// <summary>Evento dello storico, con gli snapshot come JSON generico.</summary>
    public static AuditEventDto ToDto(AuditEvent e) => new(
        e.Id,
        e.CreatedAt,
        e.Actor,
        e.ActorMemberId,
        e.Action,
        e.EntityType,
        e.EntityId,
        AuditSnapshots.ParseElement(e.Before),
        AuditSnapshots.ParseElement(e.After),
        e.ActorVerified,
        e.RevertsEventId,
        e.BatchId);
}
