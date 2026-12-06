namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Il link del gruppo è <c>/g#&lt;token&gt;</c>: il token sta nel fragment e non arriva al server.
/// Per difesa in profondità, se qualcuno usa la forma <c>/g/&lt;token&gt;</c> il percorso viene riscritto
/// in <c>/g/***</c> prima di qualsiasi log o altro middleware, così il token non viene mai registrato.
/// </summary>
public sealed class SecretPathMaskingMiddleware(RequestDelegate next)
{
    public const string MaskedLinkPath = "/g/***";

    /// <summary>Chiave in HttpContext.Items con il percorso richiesto dal client (già mascherato).</summary>
    public const string ClientPathItem = "PandaCount.ClientPath";

    public Task InvokeAsync(HttpContext http)
    {
        if (http.Request.Path.StartsWithSegments("/g", out var rest) && rest.HasValue && rest.Value!.Length > 1)
            http.Request.Path = MaskedLinkPath;
        // Il fallback SPA riscrive il percorso in /index.html: si conserva quello originale per il log.
        http.Items[ClientPathItem] = http.Request.Path.Value;
        return next(http);
    }
}
