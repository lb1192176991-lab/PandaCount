using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// All'avvio: controlla la configurazione obbligatoria e applica le migrazioni.
/// Nessun gruppo viene creato in automatico: si creano dall'amministrazione.
/// </summary>
public static class StartupInitializer
{
    /// <summary>Controlli che devono fermare l'avvio con un messaggio chiaro.</summary>
    public static void ValidateConfiguration(IConfiguration config, IHostEnvironment env)
    {
        var adminToken = config["Admin:Token"];
        if (string.IsNullOrEmpty(adminToken))
        {
            if (!env.IsDevelopment())
                throw new InvalidOperationException(
                    "Manca Admin__Token: è obbligatorio fuori da Development (almeno 32 caratteri, es. generato con `openssl rand -base64 48`).");
        }
        else if (adminToken.Length < Secrets.MinAdminTokenLength)
        {
            throw new InvalidOperationException(
                $"Admin__Token è troppo corto: servono almeno {Secrets.MinAdminTokenLength} caratteri.");
        }

        if (string.IsNullOrWhiteSpace(config.GetConnectionString("PandaCount")))
            throw new InvalidOperationException("Manca la stringa di connessione ConnectionStrings__PandaCount.");
    }

    public static async Task MigrateAsync(IServiceProvider services, CancellationToken ct = default)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<PandaCountDbContext>();
        var logger = scope.ServiceProvider.GetRequiredService<ILoggerFactory>().CreateLogger("PandaCount.Startup");
        WarnAboutProxyConfiguration(
            scope.ServiceProvider.GetRequiredService<IConfiguration>(),
            scope.ServiceProvider.GetRequiredService<IHostEnvironment>(),
            logger);
        using (Serilog.Context.LogContext.PushProperty(Logging.StartupMigrationProperty, true))
            await db.Database.MigrateAsync(ct);
        var groups = await db.Groups.CountAsync(ct);
        logger.LogInformation("Database pronto, {Groups} gruppi.", groups);
        if (groups == 0)
            logger.LogWarning("Nessun gruppo: creane uno con POST /api/admin/groups (token di amministrazione).");
    }

    /// <summary>
    /// Senza Proxy__KnownNetworks l'header X-Forwarded-For viene ignorato: dietro un reverse proxy tutte le
    /// richieste sembrano arrivare dall'IP del proxy, quindi il limite sui tentativi falliti (per IP) blocca
    /// tutti insieme e i log non hanno l'IP vero. Non ferma l'avvio (senza proxy è la configurazione giusta).
    /// </summary>
    public static void WarnAboutProxyConfiguration(IConfiguration config, IHostEnvironment env, ILogger logger)
    {
        if (env.IsDevelopment() || ProxySetup.ReadNetworks(config).Count > 0) return;
        logger.LogWarning(
            "Proxy__KnownNetworks è vuoto: X-Forwarded-For viene ignorato e ogni richiesta risulta arrivare dall'IP " +
            "della connessione. Se PandaCount è dietro un reverse proxy, imposta Proxy__KnownNetworks con la rete del proxy " +
            "(es. \"172.18.0.0/16\" o più reti separate da virgole), altrimenti il limite sui tentativi falliti vale " +
            "per tutti gli utenti insieme e i log mostrano solo l'IP del proxy.");
    }
}
