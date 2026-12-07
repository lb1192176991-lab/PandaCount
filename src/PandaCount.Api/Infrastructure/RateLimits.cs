using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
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
