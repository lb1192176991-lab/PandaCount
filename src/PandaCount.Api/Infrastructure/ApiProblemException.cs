using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Mvc;

namespace PandaCount.Api.Infrastructure;

/// <summary>Errore previsto da restituire al client come ProblemDetails (messaggi in italiano).</summary>
public sealed class ApiProblemException(
    int status, string title, IDictionary<string, string[]>? errors = null, string? code = null, TimeSpan? retryAfter = null,
    IReadOnlyDictionary<string, object?>? extensions = null)
    : Exception(title)
{
    /// <summary>Altri campi da aggiungere al ProblemDetails accanto a <c>code</c> (es. <c>currentVersion</c>).</summary>
    public IReadOnlyDictionary<string, object?>? Extensions { get; } = extensions;

    /// <summary>Valore di <c>code</c> nel ProblemDetails, per gli errori che il client deve riconoscere (vedi ProblemCodes).</summary>
    public string? Code { get; } = code;

    /// <summary>Attesa da indicare in <c>Retry-After</c> (429).</summary>
    public TimeSpan? RetryAfter { get; } = retryAfter;

    public int Status { get; } = status;
    public string Title { get; } = title;
    public IDictionary<string, string[]>? Errors { get; } = errors;

    public static ApiProblemException NotFound(string what) => new(StatusCodes.Status404NotFound, $"{what} non trovato.");

    public static ApiProblemException Conflict(string title) => new(StatusCodes.Status409Conflict, title);

    /// <summary>
    /// 409 <c>entry_conflict</c>: il movimento è cambiato rispetto a quello che il client aveva letto.
    /// <paramref name="currentVersion"/> finisce nel ProblemDetails quando è nota.
    /// </summary>
    public static ApiProblemException EntryConflict(int? currentVersion = null) => new(
        StatusCodes.Status409Conflict,
        "Il movimento è stato modificato da qualcun altro nel frattempo. Ricaricalo e riprova.",
        code: PandaCount.Shared.ProblemCodes.EntryConflict,
        extensions: currentVersion is { } v
            ? new Dictionary<string, object?> { [PandaCount.Shared.ProblemCodes.CurrentVersionExtension] = v }
            : null);

    public static ApiProblemException Validation(IDictionary<string, string[]> errors) =>
        new(StatusCodes.Status400BadRequest, "Dati non validi.", errors);

    public static ApiProblemException Validation(string field, string message) =>
        Validation(new Dictionary<string, string[]> { [field] = [message] });
}

/// <summary>Collezione di errori di validazione per campo.</summary>
public sealed class ValidationErrors
{
    private readonly Dictionary<string, List<string>> _errors = new();

    public bool HasErrors => _errors.Count > 0;

    /// <summary>Aggiunge un errore; il nome del campo viene messo in camelCase come nel JSON.</summary>
    public void Add(string field, string message)
    {
        if (field.Length > 0) field = char.ToLowerInvariant(field[0]) + field[1..];
        if (!_errors.TryGetValue(field, out var list)) _errors[field] = list = [];
        list.Add(message);
    }

    public void ThrowIfAny()
    {
        if (HasErrors)
            throw ApiProblemException.Validation(_errors.ToDictionary(kv => kv.Key, kv => kv.Value.ToArray()));
    }
}

public sealed class ApiProblemExceptionHandler(IProblemDetailsService problemDetails) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(HttpContext http, Exception exception, CancellationToken ct)
    {
        if (exception is BadHttpRequestException bad)
        {
            http.Response.StatusCode = bad.StatusCode;
            return await problemDetails.TryWriteAsync(new ProblemDetailsContext
            {
                HttpContext = http,
                ProblemDetails = new ProblemDetails { Status = bad.StatusCode, Title = "Richiesta non valida.", Detail = bad.Message },
            });
        }

        // Violazione di un vincolo unique (es. due richieste parallele che creano lo stesso membro):
        // il controllo applicativo è passato per entrambe, il database ne ha fermata una. È un conflitto, non un 500.
        if (IsUniqueViolation(exception))
        {
            http.Response.StatusCode = StatusCodes.Status409Conflict;
            return await problemDetails.TryWriteAsync(new ProblemDetailsContext
            {
                HttpContext = http,
                ProblemDetails = new ProblemDetails
                {
                    Status = StatusCodes.Status409Conflict,
                    Title = "Conflitto con una modifica contemporanea: esiste già un elemento con questi dati. Ricarica e riprova.",
                },
            });
        }

        // Token di concorrenza dei movimenti: due richieste hanno letto la stessa versione e questa è arrivata seconda.
        // Lo stesso errore arriva quando una riga da aggiornare è sparita nel frattempo: resta un conflitto, non un 500.
        if (exception is Microsoft.EntityFrameworkCore.DbUpdateConcurrencyException concurrency)
            exception = concurrency.Entries.Any(e => e.Entity is Data.Entry or Data.EntryShare)
                ? ApiProblemException.EntryConflict()
                : ApiProblemException.Conflict("Conflitto con una modifica contemporanea. Ricarica e riprova.");

        if (exception is not ApiProblemException ex) return false;

        http.Response.StatusCode = ex.Status;
        if (ex.RetryAfter is { } retryAfter)
            http.Response.Headers.RetryAfter = Math.Ceiling(retryAfter.TotalSeconds).ToString(System.Globalization.CultureInfo.InvariantCulture);
        ProblemDetails pd = ex.Errors is null
            ? new ProblemDetails { Status = ex.Status, Title = ex.Title }
            : new HttpValidationProblemDetails(ex.Errors) { Status = ex.Status, Title = ex.Title };
        if (ex.Code is not null) pd.Extensions["code"] = ex.Code;
        if (ex.Extensions is not null)
            foreach (var (key, value) in ex.Extensions) pd.Extensions[key] = value;
        return await problemDetails.TryWriteAsync(new ProblemDetailsContext { HttpContext = http, ProblemDetails = pd });
    }

    public static bool IsUniqueViolation(Exception exception) =>
        exception is Microsoft.EntityFrameworkCore.DbUpdateException { InnerException: Npgsql.PostgresException { SqlState: Npgsql.PostgresErrorCodes.UniqueViolation } }
        || exception is Npgsql.PostgresException { SqlState: Npgsql.PostgresErrorCodes.UniqueViolation };
}
