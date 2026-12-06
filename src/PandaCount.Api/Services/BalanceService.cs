using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Saldi e rimborsi suggeriti.
///
/// Convenzione (saldo positivo = il membro deve ricevere, negativo = deve dare):
/// <list type="bullet">
/// <item><c>expense</c>: il pagante ha anticipato il totale: pagato += totale; ogni membro delle quote: dovuto += quota.</item>
/// <item><c>transfer</c>: il pagante dà soldi ai membri delle quote; contabilmente è identico a expense
///   (chi dà aumenta il proprio saldo, chi riceve lo diminuisce).</item>
/// <item><c>income</c>: il "pagante" ha ricevuto il totale, che spetta ai membri delle quote: segno invertito,
///   pagato -= totale, dovuto -= quota.</item>
/// </list>
/// saldo = pagato - dovuto. Poiché la somma delle quote è uguale al totale, la somma dei saldi è sempre zero.
/// </summary>
public sealed class BalanceService(PandaCountDbContext db, GroupContext group)
{
    public async Task<BalancesResponse> GetBalancesAsync(CancellationToken ct)
    {
        var currency = await db.Groups.Where(g => g.Id == group.GroupId).Select(g => g.Currency).FirstAsync(ct);
        var members = await db.Members.AsNoTracking().Where(m => m.GroupId == group.GroupId).ToListAsync(ct);

        var entries = await db.Entries.AsNoTracking()
            .Where(e => e.GroupId == group.GroupId && e.DeletedAt == null)
            .Select(e => new { e.Type, e.PaidById, e.TotalCents })
            .ToListAsync(ct);
        var shares = await db.EntryShares.AsNoTracking()
            .Where(s => s.Entry!.GroupId == group.GroupId && s.Entry.DeletedAt == null)
            .Select(s => new { s.Entry!.Type, s.MemberId, s.AmountCents })
            .ToListAsync(ct);

        var paid = new Dictionary<Guid, long>();
        var owed = new Dictionary<Guid, long>();
        // checked: con il limite di 10^11 centesimi per movimento l'overflow non è raggiungibile, ma se succedesse
        // deve essere un errore e non un saldo sbagliato.
        foreach (var e in entries)
            paid[e.PaidById] = checked(paid.GetValueOrDefault(e.PaidById) + Sign(e.Type) * e.TotalCents);
        foreach (var s in shares)
            owed[s.MemberId] = checked(owed.GetValueOrDefault(s.MemberId) + Sign(s.Type) * s.AmountCents);

        var balances = members
            .Select(m =>
            {
                var p = paid.GetValueOrDefault(m.Id);
                var o = owed.GetValueOrDefault(m.Id);
                return new BalanceDto(m.Id, m.Name, m.ArchivedAt is not null, p, o, checked(p - o));
            })
            .OrderBy(b => b.MemberName, StringComparer.OrdinalIgnoreCase)
            .ToList();
        return new BalancesResponse(currency, balances);
    }

    public async Task<IReadOnlyList<SettlementDto>> GetSettlementsAsync(CancellationToken ct) =>
        ComputeSettlements((await GetBalancesAsync(ct)).Balances);

    /// <summary>+1 per expense e transfer, -1 per income (vedi convenzione sopra).</summary>
    public static long Sign(EntryType type) => type == EntryType.Income ? -1 : 1;

    /// <summary>
    /// Rimborsi suggeriti. Trovare il minimo assoluto di trasferimenti è NP-difficile; qui:
    /// 1) si chiudono prima le coppie debitore/creditore con importo identico (un trasferimento azzera due saldi);
    /// 2) poi, in modo greedy, il debito più grande paga il credito più grande.
    /// Il risultato ha al massimo (membri non a zero - 1) trasferimenti, è deterministico e azzera tutti i saldi.
    /// I trasferimenti vanno registrati come movimenti <c>transfer</c> con pagante = debitore e quota al creditore.
    /// </summary>
    public static IReadOnlyList<SettlementDto> ComputeSettlements(IReadOnlyList<BalanceDto> balances)
    {
        var debtors = balances.Where(b => b.BalanceCents < 0)
            .Select(b => new Party(b.MemberId, b.MemberName, -b.BalanceCents)).ToList();
        var creditors = balances.Where(b => b.BalanceCents > 0)
            .Select(b => new Party(b.MemberId, b.MemberName, b.BalanceCents)).ToList();
        var result = new List<SettlementDto>();

        foreach (var d in Ordered(debtors))
        {
            var match = Ordered(creditors).FirstOrDefault(c => c.Amount == d.Amount && c.Amount > 0);
            if (match is null || d.Amount == 0) continue;
            result.Add(new SettlementDto(d.Id, d.Name, match.Id, match.Name, d.Amount));
            match.Amount = 0;
            d.Amount = 0;
        }

        while (true)
        {
            var d = Ordered(debtors).FirstOrDefault(x => x.Amount > 0);
            var c = Ordered(creditors).FirstOrDefault(x => x.Amount > 0);
            if (d is null || c is null) break;
            var amount = Math.Min(d.Amount, c.Amount);
            result.Add(new SettlementDto(d.Id, d.Name, c.Id, c.Name, amount));
            d.Amount -= amount;
            c.Amount -= amount;
        }

        return result;
    }

    private static IEnumerable<Party> Ordered(IEnumerable<Party> parties) =>
        parties.OrderByDescending(p => p.Amount).ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase).ThenBy(p => p.Id);

    private sealed class Party(Guid id, string name, long amount)
    {
        public Guid Id { get; } = id;
        public string Name { get; } = name;
        public long Amount { get; set; } = amount;
    }
}
