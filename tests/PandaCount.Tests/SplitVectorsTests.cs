using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using PandaCount.Shared;

namespace PandaCount.Tests;

/// <summary>
/// Vettori condivisi con il client (web/src/app/core/split.spec.ts): ordine del resto e importi calcolati
/// da SplitCalculator su nomi difficili (maiuscole, accenti, ı, ſ, greco, emoji e coppie surrogate) e
/// id che differiscono in punti diversi. Il file docs/split-vectors.json è generato da qui:
/// UPDATE_VECTORS=1 dotnet test --filter SplitVectorsTests
/// Lo stesso comando genera docs/currency-vectors.json: i vettori della conversione di valuta
/// (SplitCalculator.ConvertTotal e Proportional) per l'anteprima del form.
/// </summary>
public class SplitVectorsTests
{
    private static readonly string[] Names =
    [
        "anna", "Anna", "ANNA", "Ábaco", "abaco", "Zoe", "zoe", "Émile", "emile", "Sıla", "Simone", "SILA", "sila",
        "ſara", "Sara", "Ωmega", "ωmega", "Άλφα", "αλφα", "😀 Emoji", "Zeta😀", "𝒜lice", "Alice", "ß", "SS", "ǅemal",
        "Ǆemal", "İpek", "ipek", "ﬁlippo", "Filippo", "ẞ", "ﬀ",
    ];

    private record Member(string Id, string Name);

    private record Case(string Name, string Mode, long TotalCents, Member[] Members, int[]? Weights, string[] Order, Dictionary<string, long> Amounts);

    private static string Id(int i) =>
        // Id che differiscono nel primo gruppo (anche con il bit alto, confronto senza segno) e negli ultimi byte.
        i % 3 == 0 ? $"{(0x80000000u + (uint)i * 7919u):x8}-0000-4000-8000-000000000000"
        : i % 3 == 1 ? $"{(uint)i * 104729u:x8}-0000-4000-8000-000000000000"
        : $"00000000-0000-4000-8000-{(ulong)i * 15485863UL:x12}";

    private static IEnumerable<Case> Build()
    {
        var all = Names.Select((n, i) => new Member(Id(i), n)).ToArray();
        // Nomi uguali: decide l'id (stesso nome, id che differiscono nel primo gruppo o negli ultimi byte).
        var same = new[]
        {
            new Member("80000000-0000-4000-8000-000000000000", "Anna"),
            new Member("7fffffff-ffff-4fff-bfff-ffffffffffff", "Anna"),
            new Member("00000000-0000-4000-8000-0000000000ff", "Anna"),
            new Member("00000000-0000-4000-8000-000000000100", "Anna"),
            new Member("00000000-0001-4000-8000-000000000000", "Anna"),
            new Member("00000000-0000-4000-8001-000000000000", "Anna"),
        };
        var turkish = new[] { new Member("b0000000-0000-4000-8000-000000000001", "Simone"), new Member("a0000000-0000-4000-8000-000000000002", "Sıla") };

        yield return Make("tutti i nomi, parti uguali", "equal", 1_000_000 + Names.Length - 1, all, null);
        yield return Make("tutti i nomi, quote", "weights", 999_999, all, all.Select((_, i) => 1 + i % 4).ToArray());
        yield return Make("stesso nome, decide l'id", "equal", 605, same, null);
        yield return Make("stesso nome, quote", "weights", 1001, same, [1, 2, 3, 1, 2, 3]);
        yield return Make("Sıla e Simone, 10,01 €", "equal", 1001, turkish, null);
        for (var k = 2; k <= 6; k++)
        {
            var subset = all.Where((_, i) => i % k == k - 1).Concat(same.Take(k)).ToArray();
            yield return Make($"sottoinsieme {k}, parti uguali", "equal", 10_000 + k * 17 + subset.Length - 1, subset, null);
        }
    }

    private static Case Make(string name, string mode, long total, Member[] members, int[]? weights)
    {
        var indexed = members.Select((m, i) => (m, w: weights?[i] ?? 1)).ToArray();
        var ordered = SplitCalculator.OrderForRemainder(indexed, x => x.m.Name, x => Guid.Parse(x.m.Id)).ToArray();
        var amounts = mode == "equal"
            ? SplitCalculator.Equal(total, ordered.Length)
            : SplitCalculator.Weighted(total, ordered.Select(x => x.w).ToList());
        return new Case(name, mode, total, members, weights, ordered.Select(x => x.m.Id).ToArray(),
            ordered.Select((x, i) => (x.m.Id, amounts[i])).ToDictionary(p => p.Id, p => p.Item2));
    }

    [Fact]
    public void Ordinal_order_matches_utf16_code_units_then_guid()
    {
        // Ordinale: maiuscole prima delle minuscole, ı (U+0131) dopo tutte le lettere ASCII.
        Assert.True(SplitCalculator.CompareForRemainder("Simone", Guid.Empty, "Sıla", Guid.Empty) < 0);
        Assert.True(SplitCalculator.CompareForRemainder("Zoe", Guid.Empty, "anna", Guid.Empty) < 0);
        // Coppie surrogate: confronto per unità UTF-16 (U+D835 < U+FB01), come "<" in JavaScript.
        Assert.True(SplitCalculator.CompareForRemainder("𝒜lice", Guid.Empty, "ﬁlippo", Guid.Empty) < 0);
        // A parità di nome decide Guid.CompareTo, campi senza segno: come le stringhe esadecimali minuscole.
        var low = Guid.Parse("7fffffff-ffff-4fff-bfff-ffffffffffff");
        var high = Guid.Parse("80000000-0000-4000-8000-000000000000");
        Assert.True(SplitCalculator.CompareForRemainder("Anna", low, "Anna", high) < 0);
        foreach (var c in Build())
        {
            var expected = c.Members.OrderBy(m => m.Name, StringComparer.Ordinal).ThenBy(m => m.Id, StringComparer.Ordinal).Select(m => m.Id);
            Assert.Equal(expected, c.Order);
        }
    }

    [Fact]
    public void Committed_vectors_are_up_to_date()
    {
        var json = JsonSerializer.Serialize(Build().ToArray(), new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            // Nomi leggibili nel file (niente \uXXXX per accenti ed emoji).
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        }).Replace("\r\n", "\n") + "\n";
        var path = Path.Combine(RepoRoot(), "docs", "split-vectors.json");
        if (Environment.GetEnvironmentVariable("UPDATE_VECTORS") == "1")
            File.WriteAllText(path, json, new UTF8Encoding(false));
        Assert.True(File.Exists(path), "Manca docs/split-vectors.json: lancia i test con UPDATE_VECTORS=1.");
        Assert.True(File.ReadAllText(path).Replace("\r\n", "\n") == json,
            "docs/split-vectors.json non è aggiornato: lancia i test con UPDATE_VECTORS=1 e committa il file.");
    }

    /// <summary>
    /// Conversione di valuta: totale originale e cambio (stringa decimale, mai un numero in virgola mobile) → totale
    /// convertito; quote originali nell'ordine del resto → quote convertite.
    /// </summary>
    private record CurrencyCase(string Name, long OriginalTotalCents, string ExchangeRate, long TotalCents, long[] OriginalShares, long[] Shares);

    private static IEnumerable<CurrencyCase> BuildCurrency()
    {
        yield return Convert("metà esatta, lontano da zero", "0.9225", 5000);
        yield return Convert("un centesimo a 0,5", "0.5", 1);
        yield return Convert("un centesimo che diventa zero", "0.49", 1);
        yield return Convert("totale zero", "1.2345", 0, 0);
        yield return Convert("0,1 non è esatto in virgola mobile", "0.1", 1005, 335, 335, 335);
        yield return Convert("tre quote quasi uguali", "0.9225", 3333, 3333, 3334);
        yield return Convert("parità di resto: vince il primo", "0.51", 50, 50);
        yield return Convert("quota a zero resta a zero", "0.51", 0, 100, 0);
        yield return Convert("otto decimali", "1.23456789", 12345678, 1, 87654321);
        yield return Convert("cambio molto piccolo", "0.00000001", 99_999_999_999, 1);
        yield return Convert("cambio massimo", "1000000", 99_999, 1);
        yield return Convert("importi grandi (oltre 2^53 nei prodotti)", "0.99999999", 33_333_333_333, 33_333_333_333, 33_333_333_334);
        yield return Convert("sette quote da un centesimo", "0.6", 1, 1, 1, 1, 1, 1, 1);
        yield return Convert("yen", "0.0062", 1_234_500, 765_400, 100);
    }

    private static CurrencyCase Convert(string name, string rate, params long[] originalShares)
    {
        var originalTotal = originalShares.Sum();
        var total = SplitCalculator.ConvertTotal(originalTotal, decimal.Parse(rate, System.Globalization.CultureInfo.InvariantCulture));
        return new CurrencyCase(name, originalTotal, rate, total, originalShares, SplitCalculator.Proportional(total, originalShares));
    }

    [Fact]
    public void Committed_currency_vectors_are_up_to_date()
    {
        var cases = BuildCurrency().ToArray();
        Assert.All(cases, c => Assert.Equal(c.TotalCents, c.Shares.Sum()));
        var json = JsonSerializer.Serialize(cases, new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        }).Replace("\r\n", "\n") + "\n";
        var path = Path.Combine(RepoRoot(), "docs", "currency-vectors.json");
        if (Environment.GetEnvironmentVariable("UPDATE_VECTORS") == "1")
            File.WriteAllText(path, json, new UTF8Encoding(false));
        Assert.True(File.Exists(path), "Manca docs/currency-vectors.json: lancia i test con UPDATE_VECTORS=1.");
        Assert.True(File.ReadAllText(path).Replace("\r\n", "\n") == json,
            "docs/currency-vectors.json non è aggiornato: lancia i test con UPDATE_VECTORS=1 e committa il file.");
    }

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "PandaCount.sln"))) dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("PandaCount.sln non trovato.");
    }
}
