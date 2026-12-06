namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Il link del gruppo è <c>/g/&lt;token&gt;</c>: lato server serve solo a restituire il frontend
/// (che legge il token dall'URL del browser). Il percorso viene riscritto in <c>/g/***</c>
/// prima di qualsiasi log o altro middleware, così il token non viene mai registrato.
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

/// <summary>Header di sicurezza su tutte le risposte: il token sta nell'URL, quindi niente referrer e niente indicizzazione.</summary>
public sealed class SecurityHeadersMiddleware(RequestDelegate next)
{
    public Task InvokeAsync(HttpContext http)
    {
        var h = http.Response.Headers;
        h["Referrer-Policy"] = "no-referrer";
        h["X-Robots-Tag"] = "noindex, nofollow";
        h.XContentTypeOptions = "nosniff";
        h.XFrameOptions = "DENY";
        return next(http);
    }
}
