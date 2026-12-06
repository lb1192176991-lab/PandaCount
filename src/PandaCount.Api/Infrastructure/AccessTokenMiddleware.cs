using System.Globalization;
using System.Security.Cryptography;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PandaCount.Api.Data;
using PandaCount.Shared;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Chi sta scrivendo, per lo storico modifiche. Non è un'identità verificata, tranne quando
/// <see cref="Verified"/> è true (membro protetto da passkey con sessione verificata).
/// </summary>
public sealed class RequestActor
{
    public const string Anonymous = "anonimo";
    public const string Admin = "admin";

    public string Name { get; set; } = Anonymous;
    public Guid? MemberId { get; set; }

    /// <summary>True se il membro è protetto da passkey e la richiesta ha la sua sessione verificata.</summary>
    public bool Verified { get; set; }
}

public sealed class AccessOptions
{
    /// <summary>Tentativi con token sbagliato (gruppo o admin) ammessi per IP ogni minuto; poi 429.</summary>
    public int FailedAttemptsPerMinute { get; set; } = 10;

    /// <summary>Richieste al minuto per singolo token (limite generale).</summary>
    public int RequestsPerMinutePerToken { get; set; } = 600;

    /// <summary>Import ed export al minuto per singolo token.</summary>
    public int ImportExportPerMinute { get; set; } = 20;
}

/// <summary>
/// Limite stretto sui tentativi falliti, per IP (IPv6: per /64), con il rate limiter di System.Threading.RateLimiting
/// (lo stesso usato dal middleware di ASP.NET Core). Si consuma un permesso solo quando il token è sbagliato.
/// </summary>
public sealed class FailedAccessLimiter : IDisposable
{
    private readonly PartitionedRateLimiter<string> _limiter;

    public FailedAccessLimiter(IOptions<AccessOptions> options)
    {
        var permits = Math.Max(1, options.Value.FailedAttemptsPerMinute);
        _limiter = PartitionedRateLimiter.Create<string, string>(ip =>
            RateLimitPartition.GetFixedWindowLimiter(ip, _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = permits,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
                AutoReplenishment = true,
            }));
    }

    /// <summary>Registra un tentativo fallito. Restituisce false (con i secondi di attesa) se il limite è superato.</summary>
    public bool TryRegisterFailure(string ip, out TimeSpan retryAfter)
    {
        using var lease = _limiter.AttemptAcquire(ip);
        retryAfter = lease.TryGetMetadata(MetadataName.RetryAfter, out var r) ? r : TimeSpan.FromMinutes(1);
        return lease.IsAcquired;
    }

    /// <summary>
    /// Chiave del limite per un indirizzo: l'IPv4 così com'è, per IPv6 il prefisso /64
    /// (un singolo host IPv6 di solito controlla un'intera /64 e potrebbe cambiare indirizzo a ogni tentativo).
    /// </summary>
    public static string PartitionKey(System.Net.IPAddress? address)
    {
        if (address is null) return "sconosciuto";
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.AddressFamily != System.Net.Sockets.AddressFamily.InterNetworkV6) return address.ToString();
        var bytes = address.GetAddressBytes();
        Array.Clear(bytes, 8, 8);
        return new System.Net.IPAddress(bytes) + "/64";
    }

    public void Dispose() => _limiter.Dispose();
}

/// <summary>
/// Protegge <c>/api/*</c>:
/// <list type="bullet">
/// <item><c>/api/admin/*</c> richiede <c>Authorization: Bearer &lt;Admin__Token&gt;</c>;</item>
/// <item>il resto richiede il token di un gruppo: il gruppo si ricava dall'hash SHA-256 del token
///   e da lì in poi ogni query è filtrata su quel gruppo.</item>
/// </list>
/// L'header facoltativo <c>X-PandaCount-Member</c> indica il membro scelto in "Chi sei?". Se quel membro è
/// protetto da passkey, l'header vale solo insieme al cookie della sessione verificata (vedi
/// <see cref="PasskeyCookies"/>); altrimenti la richiesta è rifiutata con 403.
/// </summary>
public sealed class AccessTokenMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(
        HttpContext http,
        FailedAccessLimiter limiter,
        IOptions<AdminOptions> adminOptions,
        GroupContext group,
        RequestActor actor,
        IProblemDetailsService problems,
        ILogger<AccessTokenMiddleware> logger)
    {
        if (!http.Request.Path.StartsWithSegments("/api"))
        {
            await next(http);
            return;
        }

        // Cache-Control: no-store è già impostato da SecurityHeadersMiddleware, all'inizio della pipeline.
        // Il limite sui tentativi falliti NON si controlla qui: un token valido passa sempre, anche da un IP
        // che ha appena sbagliato molte volte; il limite si consuma e si applica solo nei rifiuti (Reject).
        var ip = http.Connection.RemoteIpAddress?.ToString() ?? "sconosciuto";

        var token = Secrets.ReadBearer(http.Request);

        if (http.Request.Path.StartsWithSegments("/api/admin"))
        {
            var adminToken = adminOptions.Value.Token;
            if (string.IsNullOrEmpty(adminToken))
            {
                await WriteProblem(http, problems, StatusCodes.Status503ServiceUnavailable,
                    "Amministrazione non configurata: imposta Admin__Token.");
                return;
            }
            if (!Secrets.FixedTimeEquals(token, adminToken))
            {
                await Reject(http, problems, limiter, logger, ip, token, "admin");
                return;
            }
            actor.Name = RequestActor.Admin;
            await next(http);
            return;
        }

        var found = await FindGroupAsync(http, token);
        if (found is null)
        {
            await Reject(http, problems, limiter, logger, ip, token, "gruppo");
            return;
        }
        group.Set(found.Id, found.Name, found.ArchivedAt is not null);

        if (group.IsArchived && !HttpMethods.IsGet(http.Request.Method) && !HttpMethods.IsHead(http.Request.Method))
        {
            await WriteProblem(http, problems, StatusCodes.Status409Conflict,
                "Il gruppo è archiviato: è in sola lettura.");
            return;
        }

        // Sessione verificata con passkey (cookie), se c'è: vale solo per il gruppo di questo token.
        await PasskeySetup.LoadSessionAsync(http, found.Id);

        var memberHeader = http.Request.Headers[PandaCountHeaders.Member].ToString();
        if (!string.IsNullOrWhiteSpace(memberHeader))
        {
            var db = http.RequestServices.GetRequiredService<PandaCountDbContext>();
            // Il filtro globale limita già la ricerca al gruppo del token.
            var member = Guid.TryParse(memberHeader, out var memberId)
                ? await db.Members.AsNoTracking()
                    .Where(m => m.Id == memberId)
                    .Select(m => new { m.Id, m.Name, Protected = db.PasskeyCredentials.Any(c => c.MemberId == m.Id) })
                    .FirstOrDefaultAsync(http.RequestAborted)
                : null;
            if (member is null)
            {
                await WriteProblem(http, problems, StatusCodes.Status400BadRequest,
                    $"Il membro indicato in {PandaCountHeaders.Member} non esiste in questo gruppo.");
                return;
            }
            if (member.Protected)
            {
                // Membro protetto: il nome si può usare solo dopo la verifica della passkey su questo browser.
                if (http.RequestServices.GetRequiredService<PasskeySessionContext>().MemberId != member.Id)
                {
                    await WriteProblem(http, problems, StatusCodes.Status403Forbidden,
                        "Questo nome è protetto da una passkey: per usarlo serve la verifica con la passkey.",
                        PasskeyRequiredCode);
                    return;
                }
                actor.Verified = true;
            }
            actor.MemberId = member.Id;
            actor.Name = member.Name;
        }

        await next(http);
    }

    private sealed record FoundGroup(Guid Id, string Name, DateTimeOffset? ArchivedAt, byte[] Hash);

    private static async Task<FoundGroup?> FindGroupAsync(HttpContext http, string? token)
    {
        if (!Secrets.LooksLikeGroupToken(token)) return null;
        var hash = Secrets.Hash(token!);
        var db = http.RequestServices.GetRequiredService<PandaCountDbContext>();
        // Ricerca per hash (indice unico), poi confronto a tempo costante dell'hash trovato.
        var found = await db.Groups.AsNoTracking()
            .Where(g => g.AccessTokenHash == hash)
            .Select(g => new FoundGroup(g.Id, g.Name, g.ArchivedAt, g.AccessTokenHash))
            .FirstOrDefaultAsync(http.RequestAborted);
        return found is not null && CryptographicOperations.FixedTimeEquals(found.Hash, hash) ? found : null;
    }

    private static async Task Reject(
        HttpContext http, IProblemDetailsService problems, FailedAccessLimiter limiter,
        ILogger logger, string ip, string? token, string kind)
    {
        // Il token ricevuto non si registra mai, nemmeno se sbagliato.
        logger.LogWarning("Accesso {Kind} negato a {RemoteIp}: token {TokenState}.",
            kind, ip, token is null ? "mancante" : "non valido");
        if (!limiter.TryRegisterFailure(FailedAccessLimiter.PartitionKey(http.Connection.RemoteIpAddress), out var retryAfter))
        {
            http.Response.Headers.RetryAfter = Math.Ceiling(retryAfter.TotalSeconds).ToString(CultureInfo.InvariantCulture);
            await WriteProblem(http, problems, StatusCodes.Status429TooManyRequests,
                "Troppi tentativi con un link non valido. Riprova tra un minuto.");
            return;
        }
        http.Response.Headers.WWWAuthenticate = "Bearer";
        await WriteProblem(http, problems, StatusCodes.Status401Unauthorized,
            kind == "admin" ? "Token di amministrazione mancante o non valido." : "Link del gruppo mancante o non valido.");
    }

    /// <summary>Valore di <c>code</c> nel ProblemDetails del 403 per un membro protetto usato senza sessione verificata.</summary>
    public const string PasskeyRequiredCode = "passkey_required";

    internal static async Task WriteProblem(HttpContext http, IProblemDetailsService problems, int status, string title, string? code = null)
    {
        http.Response.StatusCode = status;
        var problem = new ProblemDetails { Status = status, Title = title };
        if (code is not null) problem.Extensions["code"] = code;
        await problems.WriteAsync(new ProblemDetailsContext { HttpContext = http, ProblemDetails = problem });
    }
}

public sealed class AdminOptions
{
    /// <summary>Segreto dell'istanza per /api/admin/* (almeno 32 caratteri). Obbligatorio fuori da Development.</summary>
    public string? Token { get; set; }
}
