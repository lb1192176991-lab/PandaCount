using PandaCount.Api.Services;

namespace PandaCount.Api.Infrastructure;

/// <summary>Registrazione delle opzioni e dei servizi applicativi di PandaCount.</summary>
public static class ServiceRegistration
{
    public static IServiceCollection AddPandaCountServices(this IServiceCollection services, IConfiguration config)
    {
        services.Configure<AccessOptions>(config.GetSection("Access"));
        services.Configure<AdminOptions>(config.GetSection("Admin"));
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<FailedAccessLimiter>();

        // Per richiesta: gruppo e attore li imposta AccessTokenMiddleware, i servizi li leggono.
        services.AddScoped<GroupContext>();
        services.AddScoped<RequestActor>();
        services.AddScoped<AuditWriter>();
        services.AddScoped<EntryService>();
        services.AddScoped<MemberService>();
        services.AddScoped<MemberKeyService>();
        services.AddScoped<BalanceService>();
        services.AddScoped<StatsService>();
        services.AddScoped<AuditService>();
        services.AddScoped<ImportService>();
        services.AddScoped<ExportService>();
        services.AddScoped<GroupService>();
        services.AddScoped<AdminService>();
        services.AddScoped<BackupService>();
        services.AddScoped<RestoreService>();
        services.AddScoped<RevertService>();
        services.AddScoped<RevertToDateService>();
        return services;
    }
}
