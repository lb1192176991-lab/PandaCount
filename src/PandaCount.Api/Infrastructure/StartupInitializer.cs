using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// All'avvio: applica le migrazioni, crea l'unico gruppo se manca e sistema il token d'accesso.
/// </summary>
public static class StartupInitializer
{
    public const string DefaultGroupName = "PandaCount";

    public static async Task InitializeAsync(IServiceProvider services, CancellationToken ct = default)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<PandaCountDbContext>();
        var config = scope.ServiceProvider.GetRequiredService<IConfiguration>();
        var state = scope.ServiceProvider.GetRequiredService<GroupState>();
        var logger = scope.ServiceProvider.GetRequiredService<ILoggerFactory>().CreateLogger("PandaCount.Startup");

        await db.Database.MigrateAsync(ct);

        var configuredName = config["Group:Name"];
        var configuredToken = config["Group:AccessToken"];
        if (!string.IsNullOrEmpty(configuredToken) && !GroupState.IsAcceptableToken(configuredToken))
            throw new InvalidOperationException(
                "Group__AccessToken non è valido: servono almeno 22 caratteri base64url (A-Z, a-z, 0-9, '-', '_').");

        var group = await db.Groups.OrderBy(g => g.CreatedAt).FirstOrDefaultAsync(ct);
        var generated = false;
        if (group is null)
        {
            group = new Group
            {
                Id = Guid.CreateVersion7(),
                Name = string.IsNullOrWhiteSpace(configuredName) ? DefaultGroupName : configuredName.Trim(),
                Currency = "EUR",
                AccessToken = string.IsNullOrEmpty(configuredToken) ? GroupState.GenerateToken() : configuredToken,
                CreatedAt = DateTimeOffset.UtcNow,
            };
            generated = string.IsNullOrEmpty(configuredToken);
            db.Groups.Add(group);
            logger.LogInformation("Creato il gruppo {GroupName}.", group.Name);
        }
        else
        {
            if (!string.IsNullOrWhiteSpace(configuredName) && group.Name != configuredName.Trim())
                group.Name = configuredName.Trim();
            // Se il token è impostato da variabile d'ambiente vale quello (il link non cambia dopo un restore).
            if (!string.IsNullOrEmpty(configuredToken) && group.AccessToken != configuredToken)
            {
                group.AccessToken = configuredToken;
                logger.LogInformation("Token d'accesso sincronizzato da Group__AccessToken.");
            }
        }
        await db.SaveChangesAsync(ct);

        var fromEnvironment = !string.IsNullOrEmpty(configuredToken);
        state.Initialize(group.Id, group.AccessToken, fromEnvironment);

        if (generated)
        {
            // Unico punto in cui il token finisce nel log: al primo avvio, quando l'app lo genera.
            // Con Group__AccessToken il segreto sta già nella configurazione e non viene mai scritto.
            logger.LogWarning(
                "Generato il link d'accesso al gruppo: /g/{AccessToken} (aggiungi davanti l'indirizzo pubblico dell'app). Conservalo: non verrà più mostrato.",
                group.AccessToken);
        }
    }
}
