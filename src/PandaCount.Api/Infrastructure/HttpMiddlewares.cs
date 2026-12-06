using Serilog.Core;
using Serilog.Events;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Il link del gruppo è <c>/g#&lt;token&gt;</c>: il token sta nel fragment e non arriva al server.
/// Per difesa in profondità, se qualcuno usa la forma <c>/g/&lt;token&gt;</c> (anche scritta come
/// <c>//g/&lt;token&gt;</c>, <c>/g%2F&lt;token&gt;</c>, <c>/G/&lt;token&gt;</c>...) il percorso viene riscritto
/// in <c>/g/***</c> prima di qualsiasi altro middleware, così il token non viene mai registrato.
/// </summary>
public sealed class SecretPathMaskingMiddleware(RequestDelegate next)
{
    public const string MaskedLinkPath = "/g/***";

    /// <summary>Chiave in HttpContext.Items con il percorso richiesto dal client (già mascherato).</summary>
    public const string ClientPathItem = "PandaCount.ClientPath";

    public Task InvokeAsync(HttpContext http)
    {
        var path = http.Request.Path.Value;
        if (SecretPaths.Mask(path) is var masked && !ReferenceEquals(masked, path))
        {
            http.Request.Path = masked;
            // Anche il request target grezzo (usato da alcuni log), se il server lo espone.
            var feature = http.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpRequestFeature>();
            if (feature is not null) feature.RawTarget = masked;
        }
        // Il fallback SPA riscrive il percorso in /index.html: si conserva quello originale per il log.
        http.Items[ClientPathItem] = http.Request.Path.Value;
        return next(http);
    }
}

/// <summary>Riconoscimento e mascheramento dei percorsi che contengono il token di un gruppo.</summary>
public static class SecretPaths
{
    /// <summary>
    /// Restituisce <see cref="SecretPathMaskingMiddleware.MaskedLinkPath"/> se il percorso, normalizzato
    /// (decodifica percentuale ripetuta, '\' come '/', barre multiple ridotte a una, maiuscole ignorate),
    /// è della forma <c>/g/&lt;qualcosa&gt;</c>; altrimenti restituisce la stessa istanza ricevuta.
    /// </summary>
    public static string? Mask(string? path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        var n = path;
        for (var i = 0; i < 3 && n.Contains('%'); i++)
        {
            var decoded = Uri.UnescapeDataString(n);
            if (decoded == n) break;
            n = decoded;
        }
        n = n.Replace('\\', '/');
        while (n.Contains("//", StringComparison.Ordinal)) n = n.Replace("//", "/", StringComparison.Ordinal);
        n = n.TrimStart(' ');
        if (!n.StartsWith('/')) n = "/" + n;
        return n.Length > 3 && n.StartsWith("/g/", StringComparison.OrdinalIgnoreCase) && n[3..].Trim('/').Length > 0
            ? SecretPathMaskingMiddleware.MaskedLinkPath
            : path;
    }
}

/// <summary>
/// Ultima difesa nei log: maschera le proprietà con un percorso (es. <c>RequestPath</c> dello scope di hosting,
/// che ASP.NET Core crea prima di qualsiasi middleware e quindi contiene il percorso originale).
/// </summary>
public sealed class SecretPathEnricher : ILogEventEnricher
{
    private static readonly string[] PathProperties = ["RequestPath", "ClientPath", "Path", "RawTarget", "RequestUri"];

    public void Enrich(LogEvent logEvent, ILogEventPropertyFactory propertyFactory)
    {
        foreach (var name in PathProperties)
        {
            if (logEvent.Properties.TryGetValue(name, out var value)
                && value is ScalarValue { Value: string s }
                && !ReferenceEquals(SecretPaths.Mask(s), s))
            {
                logEvent.AddOrUpdateProperty(new LogEventProperty(name, new ScalarValue(SecretPathMaskingMiddleware.MaskedLinkPath)));
            }
        }
    }
}
