namespace PandaCount.Shared;

// Contratti di GET /api/stats. Tutti gli importi sono in centesimi interi, nella valuta del gruppo
// (tranne OriginalTotalCents, che è nella valuta originale indicata accanto).

/// <summary>Spese di una categoria. <c>Category</c> null = spese senza categoria.</summary>
public sealed record CategoryStatDto(string? Category, long ExpensesCents, int ExpenseCount);

/// <summary>Spese ed entrate di un mese ("yyyy-MM").</summary>
public sealed record MonthStatDto(string Month, long ExpensesCents, int ExpenseCount, long IncomeCents, int IncomeCount);

/// <summary>
/// Un membro nelle spese del periodo: <c>PaidCents</c> è quanto ha pagato (spese di cui è il pagante),
/// <c>ShareCents</c> è la sua parte (somma delle sue quote). Le somme di entrambe le colonne sono il totale delle spese.
/// </summary>
public sealed record MemberStatDto(Guid MemberId, string MemberName, bool IsArchived, long PaidCents, long ShareCents);

/// <summary>
/// Spese inserite in una valuta estera: <c>OriginalTotalCents</c> è la somma nella valuta originale,
/// <c>ExpensesCents</c> la stessa somma convertita nella valuta del gruppo.
/// </summary>
public sealed record CurrencyStatDto(string Currency, long OriginalTotalCents, long ExpensesCents, int ExpenseCount);

/// <summary>La spesa più grande del periodo.</summary>
public sealed record LargestExpenseDto(Guid Id, DateOnly Date, string Description, string? Category, string PaidByName, long TotalCents);

/// <summary>
/// Statistiche del gruppo in un periodo (<c>From</c>/<c>To</c> come richiesti, null = senza limite).
/// Contano solo i movimenti non eliminati. Le spese sono i movimenti <c>expense</c>; le entrate (<c>income</c>)
/// sono a parte; i trasferimenti non entrano in nessun importo. <c>EntryCount</c> = spese + entrate + trasferimenti.
/// <c>AverageExpenseCents</c> è la media per spesa, arrotondata al centesimo (0 senza spese).
/// </summary>
public sealed record StatsDto(
    string Currency,
    DateOnly? From,
    DateOnly? To,
    long ExpensesCents,
    int ExpenseCount,
    long IncomeCents,
    int IncomeCount,
    int TransferCount,
    int EntryCount,
    long AverageExpenseCents,
    LargestExpenseDto? LargestExpense,
    IReadOnlyList<CategoryStatDto> Categories,
    IReadOnlyList<MonthStatDto> Months,
    IReadOnlyList<MemberStatDto> Members,
    IReadOnlyList<CurrencyStatDto> OriginalCurrencies);
