namespace PandaCount.Shared;

/// <summary>
/// Divisione di un totale in centesimi, calcolata dal server. Il client TypeScript ne ha un porting
/// (web/src/app/core/split.ts), tenuto allineato dai vettori in docs/split-vectors.json, così il form
/// mostra esattamente gli importi che salverà il server.
/// </summary>
public static class SplitCalculator
{
    /// <summary>
    /// Ordine dei partecipanti per distribuire i centesimi di resto: nome con confronto ordinale
    /// (unità UTF-16, nessuna regola di maiuscole o di cultura), poi id. È lo stesso ordine del
    /// confronto nativo delle stringhe in JavaScript, così il client lo replica senza approssimazioni;
    /// i vettori in docs/split-vectors.json lo verificano su entrambi i lati.
    /// </summary>
    public static IOrderedEnumerable<T> OrderForRemainder<T>(IEnumerable<T> items, Func<T, string> name, Func<T, Guid> id) =>
        items.OrderBy(name, StringComparer.Ordinal).ThenBy(id);

    /// <summary>Confronto usato da <see cref="OrderForRemainder{T}"/>.</summary>
    public static int CompareForRemainder(string nameA, Guid idA, string nameB, Guid idB)
    {
        var byName = string.CompareOrdinal(nameA, nameB);
        return byName != 0 ? byName : idA.CompareTo(idB);
    }

    /// <summary>
    /// Parti uguali. I centesimi di resto vanno, uno a testa, ai primi partecipanti
    /// nell'ordine ricevuto (il server ordina per nome, poi per id).
    /// </summary>
    public static long[] Equal(long totalCents, int participants)
    {
        if (participants <= 0) throw new ArgumentOutOfRangeException(nameof(participants));
        if (totalCents < 0) throw new ArgumentOutOfRangeException(nameof(totalCents));
        var baseAmount = totalCents / participants;
        var remainder = totalCents % participants;
        var result = new long[participants];
        for (var i = 0; i < participants; i++)
            result[i] = baseAmount + (i < remainder ? 1 : 0);
        return result;
    }

    /// <summary>
    /// Divisione per pesi con il metodo dei resti più grandi: ognuno riceve la parte intera
    /// di totale*peso/somma pesi, i centesimi avanzati vanno ai resti più grandi
    /// (a parità di resto, al primo nell'ordine ricevuto).
    /// </summary>
    public static long[] Weighted(long totalCents, IReadOnlyList<int> weights)
    {
        if (weights.Count == 0) throw new ArgumentOutOfRangeException(nameof(weights));
        if (totalCents < 0) throw new ArgumentOutOfRangeException(nameof(totalCents));
        if (weights.Any(w => w <= 0)) throw new ArgumentOutOfRangeException(nameof(weights));

        Int128 sum = 0;
        foreach (var w in weights) sum += w;

        var result = new long[weights.Count];
        var remainders = new Int128[weights.Count];
        long assigned = 0;
        for (var i = 0; i < weights.Count; i++)
        {
            var numerator = (Int128)totalCents * weights[i];
            result[i] = (long)(numerator / sum);
            remainders[i] = numerator % sum;
            assigned += result[i];
        }

        var left = totalCents - assigned;
        var order = Enumerable.Range(0, weights.Count)
            .OrderByDescending(i => remainders[i])
            .ThenBy(i => i)
            .Take((int)left);
        foreach (var i in order) result[i]++;
        return result;
    }

    /// <summary>
    /// Conversione di valuta di un totale in centesimi: <c>round(originale × cambio)</c> con arrotondamento della
    /// metà lontano da zero, in aritmetica <see cref="decimal"/> (mai double).
    /// </summary>
    public static long ConvertTotal(long originalCents, decimal exchangeRate)
    {
        if (originalCents < 0) throw new ArgumentOutOfRangeException(nameof(originalCents));
        if (exchangeRate <= 0) throw new ArgumentOutOfRangeException(nameof(exchangeRate));
        return checked((long)Math.Round(originalCents * exchangeRate, 0, MidpointRounding.AwayFromZero));
    }

    /// <summary>
    /// Ripartisce <paramref name="totalCents"/> in proporzione a <paramref name="parts"/> (le quote nella valuta
    /// originale) con il metodo dei resti più grandi: la somma del risultato è sempre <paramref name="totalCents"/>.
    /// A parità di resto vince il primo nell'ordine ricevuto (il server ordina per nome, poi per id); una parte a
    /// zero resta a zero. Serve a convertire le quote di un movimento in valuta estera.
    /// </summary>
    public static long[] Proportional(long totalCents, IReadOnlyList<long> parts)
    {
        if (totalCents < 0) throw new ArgumentOutOfRangeException(nameof(totalCents));
        if (parts.Any(p => p < 0)) throw new ArgumentOutOfRangeException(nameof(parts));

        Int128 sum = 0;
        foreach (var p in parts) sum += p;
        var result = new long[parts.Count];
        if (sum == 0)
        {
            if (totalCents != 0) throw new ArgumentOutOfRangeException(nameof(parts));
            return result;
        }

        var remainders = new Int128[parts.Count];
        long assigned = 0;
        for (var i = 0; i < parts.Count; i++)
        {
            var numerator = (Int128)totalCents * parts[i];
            result[i] = (long)(numerator / sum);
            remainders[i] = numerator % sum;
            assigned += result[i];
        }

        var left = totalCents - assigned;
        var order = Enumerable.Range(0, parts.Count)
            .OrderByDescending(i => remainders[i])
            .ThenBy(i => i)
            .Take((int)left);
        foreach (var i in order) result[i]++;
        return result;
    }
}
