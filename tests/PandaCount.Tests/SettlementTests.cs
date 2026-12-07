using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Tests;

public class SettlementTests
{
    [Fact]
    public void Settlements_zero_all_balances_with_few_transfers()
    {
        var rnd = new Random(42);
        for (var round = 0; round < 200; round++)
        {
            var n = rnd.Next(2, 14);
            var amounts = Enumerable.Range(0, n - 1).Select(_ => (long)rnd.Next(-50_000, 50_000)).ToList();
            amounts.Add(-amounts.Sum()); // somma zero come i saldi veri
            var balances = amounts.Select((a, i) => new BalanceDto(Guid.NewGuid(), $"M{i}", false, 0, 0, a)).ToList();

            var settlements = BalanceService.ComputeSettlements(balances);

            var result = balances.ToDictionary(b => b.MemberId, b => b.BalanceCents);
            foreach (var s in settlements)
            {
                Assert.True(s.AmountCents > 0);
                result[s.FromMemberId] += s.AmountCents; // chi paga recupera
                result[s.ToMemberId] -= s.AmountCents;
            }
            Assert.All(result.Values, v => Assert.Equal(0, v));
            Assert.True(settlements.Count <= Math.Max(0, balances.Count(b => b.BalanceCents != 0) - 1));
        }
    }

    [Fact]
    public void Exact_pairs_are_matched_first()
    {
        var a = new BalanceDto(Guid.NewGuid(), "A", false, 0, 0, 1000);
        var b = new BalanceDto(Guid.NewGuid(), "B", false, 0, 0, 300);
        var c = new BalanceDto(Guid.NewGuid(), "C", false, 0, 0, -300);
        var d = new BalanceDto(Guid.NewGuid(), "D", false, 0, 0, -1000);
        var s = BalanceService.ComputeSettlements([a, b, c, d]);
        Assert.Equal(2, s.Count);
    }
}
