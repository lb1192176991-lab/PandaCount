using Microsoft.AspNetCore.HttpOverrides;

namespace PandaCount.Api.Infrastructure;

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
