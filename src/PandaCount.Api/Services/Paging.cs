namespace PandaCount.Api.Services;

/// <summary>Paginazione: page e pageSize ricondotti a valori per cui (page - 1) * pageSize non va in overflow.</summary>
public static class Paging
{
    /// <summary>pageSize massimo degli elenchi paginati (movimenti e storico).</summary>
    public const int MaxPageSize = 500;

    public static (int Page, int PageSize) Clamp(int page, int pageSize, int maxPageSize)
    {
        pageSize = Math.Clamp(pageSize, 1, maxPageSize);
        page = Math.Clamp(page, 1, int.MaxValue / pageSize);
        return (page, pageSize);
    }
}
