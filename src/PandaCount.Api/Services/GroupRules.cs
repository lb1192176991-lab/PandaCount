using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;

namespace PandaCount.Api.Services;

/// <summary>
/// Regole di dominio che valgono sia per le modifiche dirette (membri, amministrazione) sia per l'annullamento
/// dallo storico. Lavorano senza il filtro per gruppo, così servono anche l'amministrazione.
/// </summary>
public static class GroupRules
{
    /// <summary>Il membro compare in qualche movimento, anche eliminato (i movimenti eliminati sono ripristinabili).</summary>
    public static async Task<bool> IsMemberReferencedAsync(PandaCountDbContext db, Guid memberId, CancellationToken ct) =>
        await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.PaidById == memberId, ct)
        || await db.EntryShares.IgnoreQueryFilters().AnyAsync(s => s.MemberId == memberId, ct);

    /// <summary>Si cancella solo un membro senza movimenti (anche eliminati); altrimenti va archiviato (409).</summary>
    public static async Task EnsureMemberDeletableAsync(PandaCountDbContext db, Guid memberId, CancellationToken ct)
    {
        if (await IsMemberReferencedAsync(db, memberId, ct))
            throw ApiProblemException.Conflict("Il membro ha dei movimenti: non si può eliminare, ma puoi archiviarlo.");
    }

    /// <summary>
    /// La valuta del gruppo è solo un'etichetta (gli importi non si convertono), ma un movimento in valuta estera non
    /// può avere come valuta originale quella del gruppo: se qualche movimento usa <paramref name="currency"/> come
    /// valuta estera, il gruppo non può prenderla (409).
    /// </summary>
    /// <param name="verb">Nel messaggio: «la valuta del gruppo non può <paramref name="verb"/> …» (diventare, tornare).</param>
    public static async Task EnsureCurrencyAllowedAsync(PandaCountDbContext db, Group group, string currency, string verb, CancellationToken ct)
    {
        if (currency != group.Currency
            && await db.Entries.IgnoreQueryFilters().AnyAsync(e => e.GroupId == group.Id && e.OriginalCurrency == currency, ct))
            throw ApiProblemException.Conflict(
                $"Nel gruppo ci sono movimenti inseriti in {currency} come valuta estera: la valuta del gruppo non può {verb} {currency}.");
    }
}
