using System.Threading.RateLimiting;
using Microsoft.Extensions.Options;

namespace PandaCount.Api.Infrastructure;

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
