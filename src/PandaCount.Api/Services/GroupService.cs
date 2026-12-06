using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public sealed class GroupService(PandaCountDbContext db, GroupContext group, RequestActor actor)
{
    public async Task<MeDto> GetMeAsync(CancellationToken ct)
    {
        var g = await db.Groups.AsNoTracking().FirstAsync(x => x.Id == group.GroupId, ct);
        MemberDto? member = null;
        if (actor.MemberId is { } id)
        {
            var m = await db.Members.AsNoTracking().FirstOrDefaultAsync(x => x.Id == id, ct);
            // Con un nome protetto si arriva qui solo con la chiave valida: protetto e verificato coincidono.
            if (m is not null) member = Mapping.ToDto(m, actor.Verified);
        }
        return new MeDto(new GroupDto(g.Id, g.Name, g.Currency, g.ArchivedAt is not null), member);
    }
}
