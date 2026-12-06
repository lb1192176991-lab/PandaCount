using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

public sealed class GroupService(
    PandaCountDbContext db,
    GroupState state,
    RequestActor actor,
    AuditWriter audit,
    ILogger<GroupService> logger)
{
    public async Task<MeDto> GetMeAsync(CancellationToken ct)
    {
        var group = await db.Groups.AsNoTracking().FirstAsync(g => g.Id == state.GroupId, ct);
        MemberDto? member = null;
        if (actor.MemberId is { } id)
        {
            var m = await db.Members.AsNoTracking().FirstOrDefaultAsync(x => x.Id == id, ct);
            if (m is not null) member = Mapping.ToDto(m);
        }
        return new MeDto(new GroupDto(group.Id, group.Name, group.Currency, state.TokenFromEnvironment), member);
    }

    /// <summary>Rigenera il token: il link vecchio smette subito di funzionare.</summary>
    public async Task<RotateTokenResponse> RotateTokenAsync(CancellationToken ct)
    {
        if (state.TokenFromEnvironment)
            throw ApiProblemException.Conflict(
                "Il token è impostato da Group__AccessToken: per cambiarlo modifica la variabile d'ambiente e riavvia.");

        var group = await db.Groups.FirstAsync(g => g.Id == state.GroupId, ct);
        var token = GroupState.GenerateToken();
        group.AccessToken = token;
        // Il token non finisce mai nello storico: si registra solo che è stato rigenerato.
        audit.Add(AuditAction.TokenRotated, AuditEntityType.Group, group.Id.ToString(), null, null);
        await db.SaveChangesAsync(ct);
        state.SetToken(token);
        logger.LogInformation("Token d'accesso del gruppo rigenerato da {Actor}.", actor.Name);
        return new RotateTokenResponse(token, "/g/" + token);
    }
}
