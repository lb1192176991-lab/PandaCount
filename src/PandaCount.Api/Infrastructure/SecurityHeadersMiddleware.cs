namespace PandaCount.Api.Infrastructure;

/// <summary>Header di sicurezza su tutte le risposte (OWASP Secure Headers).</summary>
public sealed class SecurityHeadersMiddleware(RequestDelegate next)
{
    /// <summary>
    /// CSP stretta, senza 'unsafe-inline' né 'unsafe-eval'. Il frontend Angular la rispetta così: script e
    /// stili solo da file (nessuno stile nei componenti, niente critical CSS inline), nessun &lt;base&gt;
    /// (base-uri 'none'), Trusted Types con le sole policy di Angular: "angular" (sanitizzazione interna)
    /// e "angular#bundler" (caricamento dei chunk lazy), più "pandacount#sw": con require-trusted-types-for
    /// 'script' il browser accetta in navigator.serviceWorker.register solo un TrustedScriptURL, e Angular
    /// passa una stringa. La policy del frontend (web/src/app/core/sw-register.ts) ignora l'argomento e
    /// restituisce sempre l'URL costante /ngsw-worker.js. Qualsiasi altra policy viene rifiutata.
    /// Il service worker è coperto da worker-src 'self'.
    /// </summary>
    public const string ContentSecurityPolicy =
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
        "connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
        "form-action 'self'; require-trusted-types-for 'script'; trusted-types angular angular#bundler pandacount#sw";

    public const string PermissionsPolicy =
        "accelerometer=(), autoplay=(), camera=(), display-capture=(), encrypted-media=(), fullscreen=(), " +
        "geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), " +
        "picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), usb=(), xr-spatial-tracking=()";

    public Task InvokeAsync(HttpContext http)
    {
        // Deciso qui, all'inizio della pipeline, prima di routing e fallback SPA: così anche i 413 del limite
        // sul corpo e i 429 del rate limiter (che rispondono prima del controllo del token) hanno no-store.
        var isApi = http.Request.Path.StartsWithSegments("/api");
        http.Response.OnStarting(() =>
        {
            var h = http.Response.Headers;
            // Le risposte dell'API non vanno mai in cache (contengono dati del gruppo).
            if (isApi) h.CacheControl = "no-store";
            h.ContentSecurityPolicy = ContentSecurityPolicy;
            h.StrictTransportSecurity = "max-age=63072000";
            h.XContentTypeOptions = "nosniff";
            h.XFrameOptions = "DENY";
            h["Referrer-Policy"] = "no-referrer";
            h["Permissions-Policy"] = PermissionsPolicy;
            h["Cross-Origin-Opener-Policy"] = "same-origin";
            h["Cross-Origin-Resource-Policy"] = "same-origin";
            h["X-Robots-Tag"] = "noindex, nofollow";
            h.Remove("Server");
            h.Remove("X-Powered-By");
            return Task.CompletedTask;
        });
        return next(http);
    }
}
