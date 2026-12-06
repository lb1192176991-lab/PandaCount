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
/// <see cref="Verified"/> è true (nome protetto e chiave valida nella richiesta).
/// </summary>
public sealed class RequestActor
{
    public const string Anonymous = "anonimo";
    public const string Admin = "admin";

    public string Name { get; set; } = Anonymous;
    public Guid? MemberId { get; set; }

    /// <summary>True se il nome del membro è protetto e la richiesta ha presentato una sua chiave valida.</summary>
    public bool Verified { get; set; }

    /// <summary>Id della chiave presentata (per indicare "questo dispositivo" nell'elenco delle chiavi).</summary>
    public Guid? KeyId { get; set; }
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
/// L'header facoltativo <c>X-PandaCount-Member</c> indica il membro scelto in "Chi sei?". Se quel membro ha il
/// nome protetto, l'header vale solo insieme a <c>X-PandaCount-Member-Key</c> con una sua chiave di dispositivo
/// (se ne confronta l'hash SHA-256, a tempo costante); altrimenti la richiesta è rifiutata con 403 e un <c>code</c>.
/// Una chiave sbagliata conta tra i tentativi falliti, come un token sbagliato; oltre il limite il 429 porta
/// lo stesso <c>code</c> del 403.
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

        var memberHeader = http.Request.Headers[PandaCountHeaders.Member].ToString();
        if (!string.IsNullOrWhiteSpace(memberHeader))
        {
            var db = http.RequestServices.GetRequiredService<PandaCountDbContext>();
            // Il filtro globale limita già la ricerca al gruppo del token.
            var member = Guid.TryParse(memberHeader, out var memberId)
                ? await db.Members.AsNoTracking()
                    .Where(m => m.Id == memberId)
                    .Select(m => new { m.Id, m.Name })
                    .FirstOrDefaultAsync(http.RequestAborted)
                : null;
            if (member is null)
            {
                await WriteProblem(http, problems, StatusCodes.Status400BadRequest,
                    $"Il membro indicato in {PandaCountHeaders.Member} non esiste in questo gruppo.");
                return;
            }
            if (!await CheckMemberKeyAsync(http, db, member.Id, actor, limiter, problems, logger, ip)) return;
            actor.MemberId = member.Id;
            actor.Name = member.Name;
        }

        await next(http);
    }

    /// <summary>
    /// Nome protetto: serve una chiave di dispositivo valida. Vale anche in un gruppo archiviato (sola lettura).
    /// Restituisce false se ha già scritto la risposta di rifiuto.
    /// </summary>
    private static async Task<bool> CheckMemberKeyAsync(
        HttpContext http, PandaCountDbContext db, Guid memberId, RequestActor actor,
        FailedAccessLimiter limiter, IProblemDetailsService problems, ILogger logger, string ip)
    {
        var presented = http.Request.Headers[PandaCountHeaders.MemberKey].ToString();
        var keys = await db.MemberKeys.AsNoTracking()
            .Where(k => k.MemberId == memberId && k.Kind == MemberKeyKind.Device)
            .Select(k => new { k.Id, k.KeyHash, k.LastUsedAt })
            .ToListAsync(http.RequestAborted);
        // Nome non protetto e nessuna chiave presentata: tutto come sempre.
        if (keys.Count == 0 && presented.Length == 0) return true;

        if (presented.Length == 0)
        {
            await WriteProblem(http, problems, StatusCodes.Status403Forbidden,
                "Questo nome è protetto: aprilo dal link personale o chiedi all'amministrazione di azzerarlo.",
                ProblemCodes.MemberKeyRequired);
            return false;
        }

        var hash = Secrets.LooksLikeGroupToken(presented) ? Secrets.Hash(presented) : null;
        Guid? matched = null;
        DateTimeOffset? lastUsed = null;
        // Si confrontano tutte le chiavi, a tempo costante: il tempo di risposta non dice quale (o se una) corrisponde.
        foreach (var k in keys)
        {
            if (hash is not null && CryptographicOperations.FixedTimeEquals(k.KeyHash, hash))
            {
                matched = k.Id;
                lastUsed = k.LastUsedAt;
            }
        }

        if (matched is null)
        {
            // La chiave ricevuta non si registra mai. Senza chiavi registrate (protezione azzerata) non c'è nulla
            // da indovinare: il rifiuto dice solo al dispositivo che la sua chiave non vale più.
            logger.LogWarning("Chiave del membro {MemberId} rifiutata per {RemoteIp}: {KeyState}.",
                memberId, ip, keys.Count == 0 ? "il nome non è più protetto" : "non valida");
            if (keys.Count > 0
                && !limiter.TryRegisterFailure(FailedAccessLimiter.PartitionKey(http.Connection.RemoteIpAddress), out var retryAfter))
            {
                http.Response.Headers.RetryAfter = Math.Ceiling(retryAfter.TotalSeconds).ToString(CultureInfo.InvariantCulture);
                // Anche oltre il limite la risposta porta il code: un dispositivo con una chiave non più valida
                // (dispositivo rimosso) fa più richieste insieme e deve capire dalla prima risposta che arriva,
                // qualunque sia, che la chiave va eliminata. Non rivela nulla in più: una chiave valida passa
                // sempre, quindi anche il 429 dice già che questa non lo è.
                await WriteProblem(http, problems, StatusCodes.Status429TooManyRequests,
                    "Troppi tentativi con una chiave non valida. Riprova tra un minuto.",
                    ProblemCodes.MemberKeyInvalid);
                return false;
            }
            await WriteProblem(http, problems, StatusCodes.Status403Forbidden,
                "La chiave di questo dispositivo non vale più per questo nome: scegli di nuovo chi sei.",
                ProblemCodes.MemberKeyInvalid);
            return false;
        }

        actor.Verified = true;
        actor.KeyId = matched;
        var now = http.RequestServices.GetRequiredService<TimeProvider>().GetUtcNow();
        if (lastUsed is null || now - lastUsed.Value >= Services.MemberKeyService.LastUsedGranularity)
        {
            await db.MemberKeys.Where(k => k.Id == matched).ExecuteUpdateAsync(s => s.SetProperty(k => k.LastUsedAt, now), http.RequestAborted);
        }
        return true;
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
