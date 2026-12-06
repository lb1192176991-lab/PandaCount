using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using Fido2NetLib;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Services;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Impostazioni delle passkey (sezione <c>Passkeys</c>), lette e controllate all'avvio.
/// Senza <c>Passkeys__RpId</c> la funzione è spenta: l'API lo dichiara in <c>GET /api/passkeys</c>
/// e l'interfaccia non la propone.
/// </summary>
public sealed class PasskeySettings
{
    public const string Section = "Passkeys";

    /// <summary>RP ID: il dominio pubblico (es. <c>count.example.org</c>). Le passkey restano legate a questo dominio.</summary>
    public string RpId { get; private init; } = "";

    public string RpName { get; private init; } = "PandaCount";

    /// <summary>Origini ammesse (schema + host + porta). Default: <c>https://&lt;RpId&gt;</c>.</summary>
    public IReadOnlySet<string> Origins { get; private init; } = new HashSet<string>();

    public TimeSpan SessionLifetime { get; private init; } = TimeSpan.FromDays(30);
    public TimeSpan ChallengeLifetime { get; private init; } = TimeSpan.FromMinutes(5);
    public int RequestsPerMinute { get; private init; } = 30;

    /// <summary>Passkey massime per membro.</summary>
    public const int MaxPerMember = 10;

    public bool Enabled => RpId.Length > 0;

    /// <summary>True se tra le origini c'è <c>http://localhost</c> (solo sviluppo e test).</summary>
    public bool AllowsInsecureLocalhost { get; private init; }

    public Fido2Configuration ToFido2Configuration() => new()
    {
        RPID = RpId,
        RPName = RpName,
        Origins = new HashSet<string>(Origins),
    };

    /// <summary>Legge la configurazione; un valore sbagliato ferma l'avvio con un messaggio che dice quale.</summary>
    public static PasskeySettings Read(IConfiguration config)
    {
        var section = config.GetSection(Section);
        var rpId = (section["RpId"] ?? "").Trim();
        var origins = ReadList(section.GetSection("Origins"));
        var sessionDays = section.GetValue<int?>("SessionDays") ?? 30;
        var perMinute = section.GetValue<int?>("RequestsPerMinute") ?? 30;
        if (sessionDays is < 1 or > 365)
            throw new InvalidOperationException("Passkeys__SessionDays deve essere tra 1 e 365.");

        if (rpId.Length == 0)
        {
            if (origins.Count > 0)
                throw new InvalidOperationException("Passkeys__Origins è impostato ma manca Passkeys__RpId (il dominio pubblico, es. count.example.org).");
            return new PasskeySettings();
        }

        if (rpId != rpId.ToLowerInvariant() || Uri.CheckHostName(rpId) != UriHostNameType.Dns || rpId.Contains(':') || rpId.Contains('/'))
            throw new InvalidOperationException(
                $"Passkeys__RpId non valido: \"{rpId}\". Serve solo il nome di dominio in minuscolo, senza schema né porta (es. count.example.org).");

        if (origins.Count == 0) origins = ["https://" + rpId];
        var normalized = new HashSet<string>(StringComparer.Ordinal);
        var insecure = false;
        foreach (var raw in origins)
        {
            if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.AbsolutePath != "/" || uri.Query.Length > 0 || uri.Fragment.Length > 0
                || uri.UserInfo.Length > 0)
                throw new InvalidOperationException($"Passkeys__Origins contiene un'origine non valida: \"{raw}\" (es. https://count.example.org).");
            var isLocalhost = uri.Host == "localhost";
            if (uri.Scheme != Uri.UriSchemeHttps && !(uri.Scheme == Uri.UriSchemeHttp && isLocalhost))
                throw new InvalidOperationException(
                    $"Passkeys__Origins: \"{raw}\" non è in HTTPS. Le passkey funzionano solo in HTTPS (http è ammesso solo per localhost, in sviluppo).");
            if (uri.Host != rpId && !uri.Host.EndsWith("." + rpId, StringComparison.Ordinal))
                throw new InvalidOperationException(
                    $"Passkeys__Origins: \"{raw}\" non appartiene al dominio di Passkeys__RpId (\"{rpId}\").");
            insecure |= uri.Scheme == Uri.UriSchemeHttp;
            normalized.Add(uri.GetLeftPart(UriPartial.Authority));
        }

        var name = (section["RpName"] ?? "").Trim();
        return new PasskeySettings
        {
            RpId = rpId,
            RpName = name.Length > 0 ? name : "PandaCount",
            Origins = normalized,
            SessionLifetime = TimeSpan.FromDays(sessionDays),
            RequestsPerMinute = Math.Max(1, perMinute),
            AllowsInsecureLocalhost = insecure,
        };
    }

    /// <summary>Valori separati da virgola in una sola variabile, oppure <c>__0</c>, <c>__1</c>, ...</summary>
    private static List<string> ReadList(IConfigurationSection section)
    {
        var values = section.GetChildren().Select(c => c.Value).ToList();
        if (section.Value is { } single) values.Add(single);
        return values.Where(v => !string.IsNullOrWhiteSpace(v))
            .SelectMany(v => v!.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries))
            .ToList();
    }
}

/// <summary>Sessione verificata della richiesta corrente (dal cookie), se c'è. La riempie AccessTokenMiddleware.</summary>
public sealed class PasskeySessionContext
{
    public Guid? SessionId { get; private set; }
    public Guid? MemberId { get; private set; }
    public DateTimeOffset? ExpiresAt { get; private set; }

    public void Set(Guid sessionId, Guid memberId, DateTimeOffset expiresAt)
    {
        SessionId = sessionId;
        MemberId = memberId;
        ExpiresAt = expiresAt;
    }

    public void Clear()
    {
        SessionId = null;
        MemberId = null;
        ExpiresAt = null;
    }
}

/// <summary>
/// Cookie della sessione verificata: uno per gruppo, così sullo stesso dispositivo convivono più gruppi.
/// <para>
/// In HTTPS il nome ha il prefisso <c>__Host-</c> (il browser lo accetta solo con <c>Secure</c>, <c>Path=/</c> e
/// senza <c>Domain</c>: un sottodominio non può sovrascriverlo) ed è <c>HttpOnly</c> (JavaScript non lo legge:
/// un eventuale XSS non può portarselo via) e <c>SameSite=Strict</c>.
/// </para>
/// <para>
/// CSRF: il cookie da solo non basta mai. Ogni richiesta a <c>/api/*</c> deve avere anche
/// <c>Authorization: Bearer &lt;token del link&gt;</c>, che il browser non aggiunge da sé: un altro sito non lo
/// conosce e non può impostare quell'header senza un preflight CORS, che il server non concede (nessun CORS).
/// Il cookie serve solo a dimostrare, in più, che questo browser ha superato la verifica della passkey.
/// </para>
/// </summary>
public static class PasskeyCookies
{
    private const string SecurePrefix = "__Host-pandacount-pk-";

    /// <summary>Solo per <c>http://localhost</c> in sviluppo e nei test: lì <c>__Host-</c> e <c>Secure</c> non sono utilizzabili.</summary>
    private const string LocalhostPrefix = "pandacount-pk-dev-";

    private static string Name(Guid groupId, bool secure) => (secure ? SecurePrefix : LocalhostPrefix) + groupId.ToString("N");

    public static string? Read(HttpRequest request, Guid groupId, PasskeySettings settings)
    {
        if (request.Cookies.TryGetValue(Name(groupId, secure: true), out var value) && Secrets.LooksLikeGroupToken(value)) return value;
        if (settings.AllowsInsecureLocalhost
            && request.Cookies.TryGetValue(Name(groupId, secure: false), out value) && Secrets.LooksLikeGroupToken(value)) return value;
        return null;
    }

    public static void Append(HttpResponse response, Guid groupId, string token, DateTimeOffset expires, bool secure) =>
        response.Cookies.Append(Name(groupId, secure), token, Options(secure, expires));

    public static void Delete(HttpResponse response, Guid groupId, PasskeySettings settings)
    {
        response.Cookies.Delete(Name(groupId, secure: true), Options(secure: true, null));
        if (settings.AllowsInsecureLocalhost) response.Cookies.Delete(Name(groupId, secure: false), Options(secure: false, null));
    }

    private static CookieOptions Options(bool secure, DateTimeOffset? expires) => new()
    {
        HttpOnly = true,
        Secure = secure,
        SameSite = SameSiteMode.Strict,
        Path = "/",
        Expires = expires,
        IsEssential = true,
    };
}

public static class PasskeySetup
{
    /// <summary>Limite di richieste per le cerimonie delle passkey.</summary>
    public const string RateLimitPolicy = "passkeys";

    public static IServiceCollection AddPandaCountPasskeys(this IServiceCollection services, IConfiguration config)
    {
        var settings = PasskeySettings.Read(config);
        services.AddSingleton(settings);
        services.AddHttpContextAccessor();
        services.AddScoped<PasskeySessionContext>();
        services.AddScoped<PasskeyService>();

        // Registrazione, accesso e rimozione: limite dedicato per link + IP, così chi insiste da un indirizzo
        // non consuma le richieste degli altri membri del gruppo.
        services.Configure<RateLimiterOptions>(o => o.AddPolicy(RateLimitPolicy, http =>
        {
            var token = Secrets.ReadBearer(http.Request) ?? "";
            var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)), 0, 16)
                      + "|" + FailedAccessLimiter.PartitionKey(http.Connection.RemoteIpAddress);
            return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = settings.RequestsPerMinute,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            });
        }));
        return services;
    }

    /// <summary>
    /// Legge il cookie della sessione verificata per il gruppo della richiesta (già impostato nel GroupContext).
    /// Una sessione scaduta o revocata equivale a nessuna sessione.
    /// </summary>
    public static async Task LoadSessionAsync(HttpContext http, Guid groupId)
    {
        var settings = http.RequestServices.GetRequiredService<PasskeySettings>();
        var token = PasskeyCookies.Read(http.Request, groupId, settings);
        if (token is null) return;
        var hash = Secrets.Hash(token);
        var now = http.RequestServices.GetRequiredService<TimeProvider>().GetUtcNow();
        var db = http.RequestServices.GetRequiredService<PandaCountDbContext>();
        // Il filtro globale limita la ricerca al gruppo del token: il cookie di un altro gruppo non vale.
        var found = await db.PasskeySessions.AsNoTracking()
            .Where(s => s.TokenHash == hash && s.ExpiresAt > now)
            .Select(s => new { s.Id, s.MemberId, s.ExpiresAt, s.TokenHash })
            .FirstOrDefaultAsync(http.RequestAborted);
        if (found is not null && CryptographicOperations.FixedTimeEquals(found.TokenHash, hash))
            http.RequestServices.GetRequiredService<PasskeySessionContext>().Set(found.Id, found.MemberId, found.ExpiresAt);
    }
}
