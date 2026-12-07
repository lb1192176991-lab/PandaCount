using PandaCount.Api.Services;

namespace PandaCount.Tests;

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
