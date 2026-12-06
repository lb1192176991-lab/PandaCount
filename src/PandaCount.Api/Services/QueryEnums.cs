using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Enum nei parametri di query con gli stessi valori del JSON (es. <c>expense</c>, <c>tokenRotated</c>).
/// Il binding standard delle minimal API userebbe i nomi C#; nell'OpenAPI questi parametri
/// sono dichiarati come enum di stringhe (vedi OpenApiSetup).
/// </summary>
public static class QueryEnums
{
    /// <summary>Parametri di query con valori enum, per lo schema OpenAPI.</summary>
    public static readonly IReadOnlyDictionary<string, Type> Parameters = new Dictionary<string, Type>(StringComparer.OrdinalIgnoreCase)
    {
        ["type"] = typeof(EntryType),
        ["entityType"] = typeof(AuditEntityType),
        ["action"] = typeof(AuditAction),
    };

    public static T? Parse<T>(string? value, string parameter) where T : struct, Enum
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (EnumStrings.TryParseWire<T>(value.Trim(), out var result)) return result;
        var allowed = string.Join(", ", Enum.GetValues<T>().Select(v => v.ToWire()));
        throw ApiProblemException.Validation(parameter, $"Valore non valido: \"{value}\". Ammessi: {allowed}.");
    }

    public static IEnumerable<string> WireValues(Type enumType) =>
        Enum.GetValues(enumType).Cast<object>().Select(v =>
            typeof(EnumStrings).GetMethod(nameof(EnumStrings.ToWire))!.MakeGenericMethod(enumType).Invoke(null, [v])!.ToString()!);
}

/// <summary>Paginazione: page e pageSize ricondotti a valori per cui (page - 1) * pageSize non va in overflow.</summary>
public static class Paging
{
    public static (int Page, int PageSize) Clamp(int page, int pageSize, int maxPageSize)
    {
        pageSize = Math.Clamp(pageSize, 1, maxPageSize);
        page = Math.Clamp(page, 1, int.MaxValue / pageSize);
        return (page, pageSize);
    }
}
