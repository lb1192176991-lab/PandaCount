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
        audit.Add(AuditAction.Created, AuditEntityType.Member, member.Id.ToString(), null, Mapping.ToSnapshot(member));
        await db.SaveChangesAsync(ct);
        return Mapping.ToDto(member, false);
    }

    public async Task<MemberDto> UpdateAsync(Guid id, UpdateMemberRequest req, CancellationToken ct)
    {
        var member = await LoadAsync(id, ct);
        await keys.EnsureCanManageAsync(id, ct);
        var before = Mapping.ToSnapshot(member);
        if (req.Name is not null)
        {
            var name = ValidateName(req.Name);
            await EnsureUniqueAsync(name, id, ct);
            member.Name = name;
        }
        if (req.IsArchived is { } archived)
            member.ArchivedAt = archived ? member.ArchivedAt ?? time.GetUtcNow() : null;

        var after = Mapping.ToSnapshot(member);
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
        var used = await db.Entries.AnyAsync(e => e.PaidById == id, ct)
                   || await db.EntryShares.AnyAsync(s => s.MemberId == id, ct);
        if (used)
            throw ApiProblemException.Conflict("Il membro ha dei movimenti: non si può eliminare, ma puoi archiviarlo.");
        audit.Add(AuditAction.Deleted, AuditEntityType.Member, member.Id.ToString(), Mapping.ToSnapshot(member), null);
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
