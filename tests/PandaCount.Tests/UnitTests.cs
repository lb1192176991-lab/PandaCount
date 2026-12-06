using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Tests;

public class StaticFileCachingTests
{
    [Theory]
    [InlineData("index.html", true)]
    [InlineData("ngsw-worker.js", true)]
    [InlineData("ngsw.json", true)]
    [InlineData("safety-worker.js", true)]
    [InlineData("main-MSQPCMFZ.js", false)]
    [InlineData("styles-NXCF2WDC.css", false)]
    [InlineData("manifest.webmanifest", false)]
    public void Service_worker_files_and_index_are_always_revalidated(string fileName, bool expected) =>
        Assert.Equal(expected, StaticFileCaching.MustRevalidate(fileName));
}

public class SplitCalculatorTests
{
    [Fact]
    public void Equal_distributes_remainder_to_first_participants()
    {
        Assert.Equal([34L, 33L, 33L], SplitCalculator.Equal(100, 3));
        Assert.Equal([3L, 3L, 2L, 2L], SplitCalculator.Equal(10, 4));
        Assert.Equal([1L, 0L, 0L], SplitCalculator.Equal(1, 3));
    }

    [Theory]
    [InlineData(100, 3)]
    [InlineData(5701, 7)]
    [InlineData(1, 13)]
    [InlineData(999_999_999, 11)]
    public void Equal_always_sums_to_total(long total, int n) =>
        Assert.Equal(total, SplitCalculator.Equal(total, n).Sum());

    [Fact]
    public void Weighted_uses_largest_remainders()
    {
        // 1000 con pesi 1,1,1 → 333,33 periodico: il centesimo va al primo.
        Assert.Equal([334L, 333L, 333L], SplitCalculator.Weighted(1000, [1, 1, 1]));
        // 1000 con pesi 2,1 → 666,67 e 333,33: il resto più grande è del primo.
        Assert.Equal([667L, 333L], SplitCalculator.Weighted(1000, [2, 1]));
        Assert.Equal(12345L, SplitCalculator.Weighted(12345, [3, 7, 1, 9]).Sum());
    }
}

public class MoneyTests
{
    [Theory]
    [InlineData("57", 5700)]
    [InlineData("0.07", 7)]
    [InlineData("33.3", 3330)]
    [InlineData("1234.56", 123456)]
    public void Decimal_to_cents_is_exact(string value, long cents)
    {
        Assert.True(Money.TryToCents(decimal.Parse(value, System.Globalization.CultureInfo.InvariantCulture), out var c));
        Assert.Equal(cents, c);
    }

    [Fact]
    public void More_than_two_decimals_is_rejected() => Assert.False(Money.TryToCents(1.005m, out _));

    [Fact]
    public void Italian_formats()
    {
        Assert.Equal("1.234,50", Money.FormatPlain(123450));
        Assert.Equal("1234,50", Money.FormatCsv(123450));
        Assert.Equal("-0,07", Money.FormatCsv(-7));
    }
}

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
