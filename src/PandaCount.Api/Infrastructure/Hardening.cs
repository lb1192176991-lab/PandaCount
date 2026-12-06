using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace PandaCount.Api.Infrastructure;

/// <summary>Rate limiting integrato di ASP.NET Core (oltre al limite sui tentativi falliti in <see cref="FailedAccessLimiter"/>).</summary>
public static class RateLimits
{
    public const string ImportExport = "import-export";

    public static IServiceCollection AddPandaCountRateLimiting(this IServiceCollection services)
    {
        services.AddRateLimiter(o =>
        {
            o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

            // Limite generale per token (o per IP se manca): solo su /api.
            o.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(http =>
            {
                if (!http.Request.Path.StartsWithSegments("/api"))
                    return RateLimitPartition.GetNoLimiter("static");
                var options = http.RequestServices.GetRequiredService<IOptions<AccessOptions>>().Value;
                return RateLimitPartition.GetFixedWindowLimiter(PartitionKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = Math.Max(1, options.RequestsPerMinutePerToken),
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                });
            });

            // Import ed export sono pesanti: limite dedicato per token.
            o.AddPolicy(ImportExport, http =>
            {
                var options = http.RequestServices.GetRequiredService<IOptions<AccessOptions>>().Value;
                return RateLimitPartition.GetFixedWindowLimiter(PartitionKey(http), _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = Math.Max(1, options.ImportExportPerMinute),
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                });
            });

            o.OnRejected = async (ctx, ct) =>
            {
                var http = ctx.HttpContext;
                if (ctx.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
                    http.Response.Headers.RetryAfter = Math.Ceiling(retryAfter.TotalSeconds).ToString(CultureInfo.InvariantCulture);
                else
                    http.Response.Headers.RetryAfter = "60";
                http.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("PandaCount.RateLimit")
                    .LogWarning("Limite di richieste superato da {RemoteIp} su {RequestPath}.", http.Connection.RemoteIpAddress, http.Request.Path.Value);
                var problems = http.RequestServices.GetRequiredService<IProblemDetailsService>();
                await problems.WriteAsync(new ProblemDetailsContext
                {
                    HttpContext = http,
                    ProblemDetails = new ProblemDetails
                    {
                        Status = StatusCodes.Status429TooManyRequests,
                        Title = "Troppe richieste. Riprova tra poco.",
                    },
                });
            };
        });
        return services;
    }

    /// <summary>Partizione: hash del token (mai il token in chiaro), oppure IP del client.</summary>
    private static string PartitionKey(HttpContext http)
    {
        var token = Secrets.ReadBearer(http.Request);
        if (!string.IsNullOrEmpty(token))
            return "t:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)), 0, 16);
        return "ip:" + (http.Connection.RemoteIpAddress?.ToString() ?? "sconosciuto");
    }
}

public static class RequestTimeouts
{
    public const string Import = "import";

    public static IServiceCollection AddPandaCountRequestTimeouts(this IServiceCollection services) =>
        services.AddRequestTimeouts(o =>
        {
            o.DefaultPolicy = new Microsoft.AspNetCore.Http.Timeouts.RequestTimeoutPolicy
            {
                Timeout = TimeSpan.FromSeconds(30),
                TimeoutStatusCode = StatusCodes.Status504GatewayTimeout,
            };
            o.AddPolicy(Import, TimeSpan.FromMinutes(2));
        });
}

/// <summary>
/// Proxy fidati per X-Forwarded-For/Proto: solo le reti in <c>Proxy__KnownNetworks</c>
/// (CIDR separati da virgola, oppure Proxy__KnownNetworks__0, __1, ...). Senza, gli header
/// inoltrati vengono ignorati: altrimenti l'IP del client sarebbe falsificabile.
/// </summary>
public static class ProxySetup
{
    public static IServiceCollection AddPandaCountForwardedHeaders(this IServiceCollection services, IConfiguration config)
    {
        var networks = ReadNetworks(config);
        services.Configure<ForwardedHeadersOptions>(o =>
        {
            o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            o.KnownIPNetworks.Clear();
            o.KnownProxies.Clear();
            foreach (var n in networks) o.KnownIPNetworks.Add(n);
            o.ForwardLimit = 1;
        });
        return services;
    }

    public static IReadOnlyList<System.Net.IPNetwork> ReadNetworks(IConfiguration config)
    {
        var section = config.GetSection("Proxy:KnownNetworks");
        var values = section.GetChildren().Select(c => c.Value).ToList();
        if (section.Value is { } single) values.Add(single);
        var result = new List<System.Net.IPNetwork>();
        foreach (var raw in values.Where(v => !string.IsNullOrWhiteSpace(v))
                     .SelectMany(v => v!.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries)))
        {
            if (!System.Net.IPNetwork.TryParse(raw, out var network))
                throw new InvalidOperationException($"Proxy__KnownNetworks contiene un CIDR non valido: \"{raw}\".");
            result.Add(network);
        }
        return result;
    }
}

/// <summary>File statici del frontend che il browser deve rivalidare a ogni richiesta (<c>Cache-Control: no-cache</c>).</summary>
public static class StaticFileCaching
{
    /// <summary>
    /// <c>index.html</c> e i file del service worker di Angular: lo script (<c>ngsw-worker.js</c>), l'elenco dei
    /// file della versione (<c>ngsw.json</c>) e il worker che disinstalla il service worker
    /// (<c>safety-worker.js</c>). Hanno un nome fisso, senza hash: con una copia vecchia in cache HTTP
    /// l'app installata resterebbe ferma alla versione precedente. Gli altri file hanno l'hash nel nome.
    /// </summary>
    public static bool MustRevalidate(string fileName) =>
        fileName is "index.html" or "ngsw-worker.js" or "ngsw.json" or "safety-worker.js";
}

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
