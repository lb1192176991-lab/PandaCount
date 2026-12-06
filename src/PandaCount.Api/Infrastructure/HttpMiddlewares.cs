namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Il link del gruppo è <c>/g#&lt;token&gt;</c>: il token sta nel fragment e non arriva al server.
/// Per difesa in profondità, se qualcuno usa la forma <c>/g/&lt;token&gt;</c> il percorso viene riscritto
/// in <c>/g/***</c> prima di qualsiasi log o altro middleware, così il token non viene mai registrato.
/// </summary>
public sealed class SecretPathMaskingMiddleware(RequestDelegate next)
{
    public const string MaskedLinkPath = "/g/***";

    public Task InvokeAsync(HttpContext http)
    {
        if (http.Request.Path.StartsWithSegments("/g", out var rest) && rest.HasValue && rest.Value!.Length > 1)
            http.Request.Path = MaskedLinkPath;
        return next(http);
    }
}
