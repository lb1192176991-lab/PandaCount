using Microsoft.AspNetCore.Mvc;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Rifiuta con 413 i corpi dichiarati più grandi del limite dell'endpoint (1 MB, 5 MB per l'import).
/// Kestrel applica comunque lo stesso limite anche ai corpi senza Content-Length.
/// </summary>
public sealed class BodySizeLimitMiddleware(RequestDelegate next)
{
    public const long DefaultLimit = 1024 * 1024;

    public async Task InvokeAsync(HttpContext http, IProblemDetailsService problems)
    {
        var limit = http.GetEndpoint()?.Metadata.GetMetadata<Microsoft.AspNetCore.Http.Metadata.IRequestSizeLimitMetadata>()?.MaxRequestBodySize
                    ?? DefaultLimit;
        if (http.Request.ContentLength > limit)
        {
            http.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            await problems.WriteAsync(new ProblemDetailsContext
            {
                HttpContext = http,
                ProblemDetails = new ProblemDetails
                {
                    Status = StatusCodes.Status413PayloadTooLarge,
                    Title = $"Richiesta troppo grande (massimo {limit / 1024 / 1024} MB).",
                },
            });
            return;
        }
        await next(http);
    }
}
