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
        await db.Database.MigrateAsync(ct);
        var groups = await db.Groups.CountAsync(ct);
        logger.LogInformation("Database pronto, {Groups} gruppi.", groups);
        if (groups == 0)
            logger.LogWarning("Nessun gruppo: creane uno con POST /api/admin/groups (token di amministrazione).");
    }
}
