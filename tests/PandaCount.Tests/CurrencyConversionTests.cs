using PandaCount.Shared;

namespace PandaCount.Tests;

public class CurrencyConversionTests
{
    [Theory]
    [InlineData(5000, "0.9225", 4613)]   // 46,125 → 46,13 (metà lontano da zero)
    [InlineData(1, "0.5", 1)]
    [InlineData(3, "0.5", 2)]
    [InlineData(1, "0.49", 0)]
    [InlineData(0, "123.45", 0)]
    [InlineData(100_000_000_000, "1000000", 100_000_000_000_000_000)]
    [InlineData(99, "0.00000001", 0)]
    [InlineData(1005, "0.1", 101)]       // 100,5: con double 1005 * 0.1 = 100.50000000000001, qui è esatto
    public void ConvertTotal_rounds_half_away_from_zero_with_decimal(long original, string rate, long expected) =>
        Assert.Equal(expected, SplitCalculator.ConvertTotal(original, decimal.Parse(rate, System.Globalization.CultureInfo.InvariantCulture)));

    [Fact]
    public void Proportional_uses_largest_remainders_and_keeps_zero_parts_at_zero()
    {
        Assert.Equal([3075L, 3075L, 3075L], SplitCalculator.Proportional(9225, [3333, 3333, 3334]));
        Assert.Equal([26L, 25L], SplitCalculator.Proportional(51, [50, 50]));
        Assert.Equal([0L, 51L, 0L], SplitCalculator.Proportional(51, [0, 100, 0]));
        Assert.Equal([0L, 0L], SplitCalculator.Proportional(0, [1, 300]));
        Assert.Equal([0L, 0L], SplitCalculator.Proportional(0, [0, 0]));
        Assert.Empty(SplitCalculator.Proportional(0, []));
        Assert.Throws<ArgumentOutOfRangeException>(() => SplitCalculator.Proportional(1, [0, 0]));
        Assert.Throws<ArgumentOutOfRangeException>(() => SplitCalculator.Proportional(1, [-1, 2]));
    }

    [Theory]
    [InlineData(9225, new long[] { 3333, 3333, 3334 })]
    [InlineData(1, new long[] { 1, 1, 1, 1, 1, 1, 1 })]
    [InlineData(100_000_000_000, new long[] { 100_000_000_000, 99_999_999_999, 1, 0 })]
    [InlineData(777, new long[] { 5, 0, 7, 11, 13 })]
    public void Proportional_always_sums_to_total(long total, long[] parts)
    {
        var result = SplitCalculator.Proportional(total, parts);
        Assert.Equal(total, result.Sum());
        Assert.All(result.Zip(parts), x => Assert.True(x.Second > 0 || x.First == 0));
    }
}
