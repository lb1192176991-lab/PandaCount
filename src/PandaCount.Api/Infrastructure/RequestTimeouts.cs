namespace PandaCount.Api.Infrastructure;

/// <summary>Timeout delle richieste: 30 secondi, 2 minuti per import e ripristino.</summary>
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
