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
    public static void Configure(LoggerConfiguration lc, IConfiguration config, IHostEnvironment env, IServiceProvider services)
    {
        lc.MinimumLevel.Information()
            .MinimumLevel.Override("Microsoft.AspNetCore", LogEventLevel.Warning)
            .MinimumLevel.Override("Microsoft.EntityFrameworkCore", LogEventLevel.Warning)
            .ReadFrom.Configuration(config)
            .ReadFrom.Services(services)
            .Enrich.FromLogContext();

        var json = config.GetValue<bool?>("Serilog:Json") ?? !env.IsDevelopment();
        if (json)
            lc.WriteTo.Console(new RenderedCompactJsonFormatter());
        else
            lc.WriteTo.Console(outputTemplate:
                "[{Timestamp:HH:mm:ss} {Level:u3}] {SourceContext}: {Message:lj} {Properties:j}{NewLine}{Exception}");
    }

    /// <summary>Un evento per richiesta HTTP con metodo, rotta, stato, durata, membro e TraceId.</summary>
    public static IApplicationBuilder UsePandaCountRequestLogging(this IApplicationBuilder app) =>
        app.UseSerilogRequestLogging(o =>
        {
            o.MessageTemplate = "HTTP {RequestMethod} {RequestPath} risposto {StatusCode} in {Elapsed:0.0} ms";
            o.GetLevel = (http, _, ex) =>
                http.Request.Path.StartsWithSegments("/healthz") ? LogEventLevel.Verbose // fuori dal log: lo chiama Prometheus di continuo
                : ex is not null || http.Response.StatusCode >= 500 ? LogEventLevel.Error
                : LogEventLevel.Information;
            o.EnrichDiagnosticContext = (diag, http) =>
            {
                // RequestPath è già mascherato da SecretPathMaskingMiddleware; Authorization non si registra mai.
                if (http.GetEndpoint() is RouteEndpoint route) diag.Set("RequestRoute", route.RoutePattern.RawText);
                var actor = http.RequestServices.GetService<RequestActor>();
                if (actor is not null)
                {
                    diag.Set("Member", actor.Name);
                    if (actor.MemberId is { } id) diag.Set("MemberId", id);
                }
            };
        });
}
