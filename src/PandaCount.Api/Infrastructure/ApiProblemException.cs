using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Mvc;

namespace PandaCount.Api.Infrastructure;

/// <summary>Errore previsto da restituire al client come ProblemDetails (messaggi in italiano).</summary>
public sealed class ApiProblemException(int status, string title, IDictionary<string, string[]>? errors = null)
    : Exception(title)
{
    public int Status { get; } = status;
    public string Title { get; } = title;
    public IDictionary<string, string[]>? Errors { get; } = errors;

    public static ApiProblemException NotFound(string what) => new(StatusCodes.Status404NotFound, $"{what} non trovato.");

    public static ApiProblemException Conflict(string title) => new(StatusCodes.Status409Conflict, title);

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

        if (exception is not ApiProblemException ex) return false;

        http.Response.StatusCode = ex.Status;
        ProblemDetails pd = ex.Errors is null
            ? new ProblemDetails { Status = ex.Status, Title = ex.Title }
            : new HttpValidationProblemDetails(ex.Errors) { Status = ex.Status, Title = ex.Title };
        return await problemDetails.TryWriteAsync(new ProblemDetailsContext { HttpContext = http, ProblemDetails = pd });
    }

    public static bool IsUniqueViolation(Exception exception) =>
        exception is Microsoft.EntityFrameworkCore.DbUpdateException { InnerException: Npgsql.PostgresException { SqlState: Npgsql.PostgresErrorCodes.UniqueViolation } }
        || exception is Npgsql.PostgresException { SqlState: Npgsql.PostgresErrorCodes.UniqueViolation };
}
