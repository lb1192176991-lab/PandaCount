using System.Collections.Concurrent;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Infrastructure;

/// <summary>Chi sta scrivendo, per lo storico modifiche. Non è un'identità verificata.</summary>
public sealed class RequestActor
{
    public const string Anonymous = "anonimo";

    public string Name { get; set; } = Anonymous;
    public Guid? MemberId { get; set; }
}

public sealed class AccessOptions
{
    /// <summary>Tentativi falliti ammessi per IP in un minuto prima di rispondere 429.</summary>
    public int MaxFailedAttemptsPerMinute { get; set; } = 10;

    /// <summary>Tetto globale ai tentativi falliti al minuto (tutti gli IP insieme).</summary>
    public int MaxFailedAttemptsPerMinuteGlobal { get; set; } = 200;
}

/// <summary>Limita i tentativi con token sbagliato, per IP e in totale, su finestre di un minuto.</summary>
public sealed class FailedAccessLimiter(TimeProvider time)
{
    private const string GlobalKey = "*";
    private readonly ConcurrentDictionary<string, Window> _windows = new();

    private sealed class Window
    {
        public long Minute;
        public int Count;
    }

    public bool IsBlocked(string ip, AccessOptions options) =>
        Count(ip) >= options.MaxFailedAttemptsPerMinute || Count(GlobalKey) >= options.MaxFailedAttemptsPerMinuteGlobal;

    public void RegisterFailure(string ip)
    {
        Increment(ip);
        Increment(GlobalKey);
        if (_windows.Count > 10_000) Cleanup();
    }

    private long CurrentMinute => time.GetUtcNow().ToUnixTimeSeconds() / 60;

    private int Count(string key) =>
        _windows.TryGetValue(key, out var w) && Volatile.Read(ref w.Minute) == CurrentMinute ? Volatile.Read(ref w.Count) : 0;

    private void Increment(string key)
    {
        var w = _windows.GetOrAdd(key, _ => new Window());
        var minute = CurrentMinute;
        lock (w)
        {
            if (w.Minute != minute)
            {
                w.Minute = minute;
                w.Count = 0;
            }
            w.Count++;
        }
    }

    private void Cleanup()
    {
        var minute = CurrentMinute;
        foreach (var (key, w) in _windows)
            if (w.Minute != minute) _windows.TryRemove(key, out _);
    }
}

/// <summary>
/// Protegge <c>/api/*</c>: serve <c>Authorization: Bearer &lt;token del gruppo&gt;</c>.
/// L'header facoltativo <c>X-PandaCount-Member</c> indica il membro scelto in "Chi sei?".
/// </summary>
public sealed class AccessTokenMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(
        HttpContext http,
        GroupState group,
        FailedAccessLimiter limiter,
        Microsoft.Extensions.Options.IOptions<AccessOptions> options,
        RequestActor actor,
        IProblemDetailsService problems,
        ILogger<AccessTokenMiddleware> logger)
    {
        if (!http.Request.Path.StartsWithSegments("/api"))
        {
            await next(http);
            return;
        }

        var ip = http.Connection.RemoteIpAddress?.ToString() ?? "sconosciuto";
        if (limiter.IsBlocked(ip, options.Value))
        {
            logger.LogWarning("Richiesta bloccata da {RemoteIp}: troppi tentativi con token non valido.", ip);
            http.Response.Headers.RetryAfter = "60";
            await WriteProblem(http, problems, StatusCodes.Status429TooManyRequests,
                "Troppi tentativi con un link non valido. Riprova tra un minuto.");
            return;
        }

        var token = ReadBearer(http.Request.Headers.Authorization.ToString());
        if (!group.IsValid(token))
        {
            limiter.RegisterFailure(ip);
            // Il token ricevuto non si registra mai, nemmeno se sbagliato.
            logger.LogWarning("Accesso negato a {RemoteIp}: token {TokenState}.", ip, token is null ? "mancante" : "non valido");
            http.Response.Headers.WWWAuthenticate = "Bearer";
            await WriteProblem(http, problems, StatusCodes.Status401Unauthorized,
                "Link del gruppo mancante o non valido.");
            return;
        }

        var memberHeader = http.Request.Headers[PandaCountHeaders.Member].ToString();
        if (!string.IsNullOrWhiteSpace(memberHeader))
        {
            var db = http.RequestServices.GetRequiredService<PandaCountDbContext>();
            var member = Guid.TryParse(memberHeader, out var memberId)
                ? await db.Members.AsNoTracking()
                    .Where(m => m.Id == memberId && m.GroupId == group.GroupId)
                    .Select(m => new { m.Id, m.Name })
                    .FirstOrDefaultAsync(http.RequestAborted)
                : null;
            if (member is null)
            {
                await WriteProblem(http, problems, StatusCodes.Status400BadRequest,
                    $"Il membro indicato in {PandaCountHeaders.Member} non esiste in questo gruppo.");
                return;
            }
            actor.MemberId = member.Id;
            actor.Name = member.Name;
        }

        await next(http);
    }

    private static string? ReadBearer(string header)
    {
        const string prefix = "Bearer ";
        return header.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? header[prefix.Length..].Trim() : null;
    }

    private static async Task WriteProblem(HttpContext http, IProblemDetailsService problems, int status, string title)
    {
        http.Response.StatusCode = status;
        await problems.WriteAsync(new ProblemDetailsContext
        {
            HttpContext = http,
            ProblemDetails = new ProblemDetails { Status = status, Title = title },
        });
    }
}
