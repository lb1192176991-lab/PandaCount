using Microsoft.AspNetCore.Routing;
using Serilog;
using Serilog.Events;
using Serilog.Formatting.Compact;

namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Log con Serilog. In produzione una riga JSON compatta per evento su stdout (Alloy la legge dal
/// socket Docker e la manda a Loki); in sviluppo testo leggibile. TraceId e SpanId dell'Activity
/// di ASP.NET Core sono in ogni evento (<c>@tr</c>/<c>@sp</c> nel JSON).
/// </summary>
public static class Logging
{
    // Garantisce che ASP.NET Core crei sempre l'Activity della richiesta (TraceId/SpanId nei log)
    // anche senza OpenTelemetry: basta un listener sulla sua ActivitySource.
    private static readonly System.Diagnostics.ActivityListener AspNetCoreActivities = CreateListener();

    private static System.Diagnostics.ActivityListener CreateListener()
    {
        var listener = new System.Diagnostics.ActivityListener
        {
            ShouldListenTo = s => s.Name == "Microsoft.AspNetCore",
            Sample = (ref System.Diagnostics.ActivityCreationOptions<System.Diagnostics.ActivityContext> _) =>
                System.Diagnostics.ActivitySamplingResult.PropagationData,
        };
        System.Diagnostics.ActivitySource.AddActivityListener(listener);
        return listener;
    }

    public static void Configure(LoggerConfiguration lc, IConfiguration config, IHostEnvironment env, IServiceProvider services)
    {
        _ = AspNetCoreActivities;
        lc.MinimumLevel.Information()
            .MinimumLevel.Override("Microsoft.AspNetCore", LogEventLevel.Warning)
            .MinimumLevel.Override("Microsoft.EntityFrameworkCore", LogEventLevel.Warning)
            .ReadFrom.Configuration(config)
            .ReadFrom.Services(services)
            .Enrich.FromLogContext()
            .Enrich.With<SecretPathEnricher>()
            .Filter.ByExcluding(IsExpectedMigrationProbe);

        var json = config.GetValue<bool?>("Serilog:Json") ?? !env.IsDevelopment();
        if (json)
            lc.WriteTo.Console(new RenderedCompactJsonFormatter());
        else
            lc.WriteTo.Console(outputTemplate:
                "[{Timestamp:HH:mm:ss} {Level:u3}] {SourceContext}: {Message:lj} {Properties:j}{NewLine}{Exception}");
    }

    /// <summary>Proprietà messa nel LogContext durante le migrazioni all'avvio.</summary>
    public const string StartupMigrationProperty = "StartupMigration";

    /// <summary>
    /// Al primo avvio su un database vuoto EF Core legge la tabella <c>ef_migrations</c>, che ancora non esiste,
    /// e registra l'errore del comando a livello Error anche se subito dopo crea tutto senza problemi.
    /// Si scarta solo quell'evento: emesso durante le migrazioni all'avvio (proprietà nel LogContext),
    /// categoria <c>Microsoft.EntityFrameworkCore.Database.Command</c>, evento CommandError (20102),
    /// comando che legge <c>ef_migrations</c>. Qualsiasi altro errore resta visibile.
    /// </summary>
    public static bool IsExpectedMigrationProbe(LogEvent e) =>
        e.Level >= LogEventLevel.Error
        && e.Properties.ContainsKey(StartupMigrationProperty)
        && e.Properties.GetValueOrDefault("SourceContext") is ScalarValue { Value: "Microsoft.EntityFrameworkCore.Database.Command" }
        && e.Properties.GetValueOrDefault("EventId") is StructureValue eventId
        && eventId.Properties.Any(p => p.Name == "Id" && p.Value is ScalarValue { Value: 20102 })
        && e.Properties.GetValueOrDefault("commandText") is ScalarValue { Value: string sql }
        && sql.Contains("ef_migrations", StringComparison.Ordinal);

    /// <summary>Un evento per richiesta HTTP con metodo, rotta, stato, durata, membro e TraceId.</summary>
    public static IApplicationBuilder UsePandaCountRequestLogging(this IApplicationBuilder app) =>
        app.UseSerilogRequestLogging(o =>
        {
            // Logger dell'app (non quello statico globale), così anche più istanze nello stesso processo (test) restano separate.
            o.Logger = app.ApplicationServices.GetService<Serilog.ILogger>();
            o.MessageTemplate = "HTTP {RequestMethod:l} {RequestPath:l} risposto {StatusCode} in {Elapsed:0.0} ms";
            o.GetLevel = (http, _, ex) =>
                http.Request.Path.StartsWithSegments("/healthz") ? LogEventLevel.Verbose // fuori dal log: lo chiama Prometheus di continuo
                : ex is not null || http.Response.StatusCode >= 500 ? LogEventLevel.Error
                : LogEventLevel.Information;
            o.EnrichDiagnosticContext = (diag, http) =>
            {
                // RequestPath è già mascherato da SecretPathMaskingMiddleware; Authorization e le chiavi dei membri
                // (header X-PandaCount-Member-Key e X-PandaCount-New-Member-Key) non si registrano mai.
                if (http.GetEndpoint() is RouteEndpoint route) diag.Set("RequestRoute", route.RoutePattern.RawText);
                if (http.Items[SecretPathMaskingMiddleware.ClientPathItem] is string clientPath && clientPath != http.Request.Path.Value)
                    diag.Set("ClientPath", clientPath);
                var actor = http.RequestServices.GetService<RequestActor>();
                if (actor is not null)
                {
                    diag.Set("Member", actor.Name);
                    if (actor.MemberId is { } id) diag.Set("MemberId", id);
                    if (actor.Verified) diag.Set("MemberVerified", true);
                }
            };
        });
}
