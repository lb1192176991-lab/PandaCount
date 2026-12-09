using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public sealed class MemberService(PandaCountDbContext db, AuditWriter audit, GroupContext group, TimeProvider time, MemberKeyService keys)
{
    public const int MaxNameLength = 100;

    public async Task<IReadOnlyList<MemberDto>> ListAsync(bool includeArchived, CancellationToken ct)
    {
        var q = db.Members.AsNoTracking().Where(m => m.GroupId == group.GroupId);
        if (!includeArchived) q = q.Where(m => m.ArchivedAt == null);
        var list = await q.ToListAsync(ct);
        var isProtected = await keys.ProtectedMemberIdsAsync(ct);
        return list.OrderBy(m => m.Name, StringComparer.OrdinalIgnoreCase).Select(m => Mapping.ToDto(m, isProtected.Contains(m.Id))).ToList();
    }

    public async Task<MemberDto> GetAsync(Guid id, CancellationToken ct) =>
        Mapping.ToDto(await LoadAsync(id, ct), await keys.IsProtectedAsync(id, ct));

    public async Task<MemberDto> CreateAsync(CreateMemberRequest req, CancellationToken ct)
    {
        var name = ValidateName(req.Name);
        await EnsureUniqueAsync(name, null, ct);
        var member = NewMember(name);
        db.Members.Add(member);
        audit.Add(AuditAction.Created, AuditEntityType.Member, member.Id.ToString(), null, AuditSnapshots.Of(member));
        await db.SaveChangesAsync(ct);
        return Mapping.ToDto(member, false);
    }

    public async Task<MemberDto> UpdateAsync(Guid id, UpdateMemberRequest req, CancellationToken ct)
    {
        var member = await LoadAsync(id, ct);
        await keys.EnsureCanManageAsync(id, ct);
        var before = AuditSnapshots.Of(member);
        if (req.Name is not null)
        {
            var name = ValidateName(req.Name);
            await EnsureUniqueAsync(name, id, ct);
            member.Name = name;
        }
        if (req.IsArchived is { } archived)
            member.ArchivedAt = archived ? member.ArchivedAt ?? time.GetUtcNow() : null;
        if (req.Payment is { } payment)
        {
            var valid = ValidatePayment(payment);
            member.Iban = valid.Iban;
            member.PaypalMe = valid.PaypalMe;
            member.PaymentNote = valid.Note;
        }

        var after = AuditSnapshots.Of(member);
        if (after != before)
        {
            audit.Add(AuditAction.Updated, AuditEntityType.Member, member.Id.ToString(), before, after);
            await db.SaveChangesAsync(ct);
        }
        return Mapping.ToDto(member, await keys.IsProtectedAsync(id, ct));
    }

    /// <summary>Si cancella solo un membro senza movimenti (anche cancellati); altrimenti va archiviato.</summary>
    public async Task DeleteAsync(Guid id, CancellationToken ct)
    {
        var member = await LoadAsync(id, ct);
        await keys.EnsureCanManageAsync(id, ct);
        await GroupRules.EnsureMemberDeletableAsync(db, id, ct);
        audit.Add(AuditAction.Deleted, AuditEntityType.Member, member.Id.ToString(), AuditSnapshots.Of(member), null);
        db.Members.Remove(member);
        await db.SaveChangesAsync(ct);
    }

    public Member NewMember(string name) => new()
    {
        Id = Guid.CreateVersion7(),
        GroupId = group.GroupId,
        Name = name,
        CreatedAt = time.GetUtcNow(),
    };

    private async Task<Member> LoadAsync(Guid id, CancellationToken ct) =>
        await db.Members.FirstOrDefaultAsync(m => m.Id == id && m.GroupId == group.GroupId, ct)
        ?? throw ApiProblemException.NotFound("Membro");

    private async Task EnsureUniqueAsync(string name, Guid? exceptId, CancellationToken ct)
    {
        if (await db.Members.AnyAsync(m => m.GroupId == group.GroupId && m.Name == name && m.Id != exceptId, ct))
            throw ApiProblemException.Conflict($"Esiste già un membro che si chiama \"{name}\".");
    }

    /// <summary>Dati di pagamento normalizzati; 400 con un errore per campo (<c>payment.iban</c>, …) se qualcuno non va.</summary>
    private static MemberPaymentDto ValidatePayment(MemberPaymentDto payment)
    {
        var iban = PaymentDetails.ValidateIban(payment.Iban);
        var paypal = PaymentDetails.ValidatePaypalMe(payment.PaypalMe);
        var note = PaymentDetails.ValidateNote(payment.Note);
        var errors = new Dictionary<string, string[]>();
        if (iban.Error is { } e1) errors["payment.iban"] = [e1];
        if (paypal.Error is { } e2) errors["payment.paypalMe"] = [e2];
        if (note.Error is { } e3) errors["payment.note"] = [e3];
        if (errors.Count > 0) throw ApiProblemException.Validation(errors);
        return new MemberPaymentDto(iban.Value, paypal.Value, note.Value);
    }

    private static string ValidateName(string? name)
    {
        var trimmed = name?.Trim() ?? "";
        if (trimmed.Length == 0) throw ApiProblemException.Validation("name", "Il nome è obbligatorio.");
        if (trimmed.Length > MaxNameLength)
            throw ApiProblemException.Validation("name", $"Il nome può avere al massimo {MaxNameLength} caratteri.");
        if (!Limits.IsCleanText(trimmed))
            throw ApiProblemException.Validation("name", "Il nome contiene caratteri non ammessi.");
        return trimmed;
    }
}
