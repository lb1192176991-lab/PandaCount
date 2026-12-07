using PandaCount.Shared;

namespace PandaCount.Tests;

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
