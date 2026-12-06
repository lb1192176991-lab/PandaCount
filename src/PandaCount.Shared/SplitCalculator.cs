namespace PandaCount.Shared;

/// <summary>
/// Divisione di un totale in centesimi. È condivisa con il client così il form mostra
/// esattamente gli importi che salverà il server.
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
}
