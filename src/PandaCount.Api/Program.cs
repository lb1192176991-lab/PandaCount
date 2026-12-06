using System.Net;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Endpoints;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using Serilog;

var builder = WebApplication.CreateBuilder(args);

// Log: Serilog configurato da appsettings/variabili d'ambiente (Serilog__MinimumLevel__Default, ...).
builder.Services.AddSerilog((services, lc) => Logging.Configure(lc, builder.Configuration, builder.Environment, services));

var connectionString = builder.Configuration.GetConnectionString("PandaCount")
    ?? throw new InvalidOperationException("Manca la stringa di connessione ConnectionStrings__PandaCount.");
builder.Services.AddDbContext<PandaCountDbContext>(o => o.UseNpgsql(connectionString));

builder.Services.ConfigureHttpJsonOptions(o =>
{
    // Lo schema OpenAPI riflette required/nullable reali, e il server li fa rispettare in ingresso.
    o.SerializerOptions.RespectNullableAnnotations = true;
    o.SerializerOptions.RespectRequiredConstructorParameters = true;
});
builder.Services.AddProblemDetails();
builder.Services.AddExceptionHandler<ApiProblemExceptionHandler>();
builder.Services.AddPandaCountOpenApi();

builder.Services.Configure<AccessOptions>(builder.Configuration.GetSection("Access"));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<GroupState>();
builder.Services.AddSingleton<FailedAccessLimiter>();
builder.Services.AddScoped<RequestActor>();
builder.Services.AddScoped<AuditWriter>();
builder.Services.AddScoped<EntryService>();
builder.Services.AddScoped<MemberService>();
builder.Services.AddScoped<BalanceService>();
builder.Services.AddScoped<AuditService>();
builder.Services.AddScoped<ImportService>();
builder.Services.AddScoped<ExportService>();
builder.Services.AddScoped<GroupService>();

// Dietro Caddy: si fidano gli X-Forwarded-* solo da loopback e reti private (rete Docker del homelab).
builder.Services.Configure<ForwardedHeadersOptions>(o =>
{
    o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse("10.0.0.0/8"));
    o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse("172.16.0.0/12"));
    o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse("192.168.0.0/16"));
    o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse("fc00::/7"));
});

var app = builder.Build();

await StartupInitializer.InitializeAsync(app.Services);

app.UseForwardedHeaders();
// Prima di tutto il resto: il token in /g/<token> non deve arrivare ai log né ad altri middleware.
app.UseMiddleware<SecretPathMaskingMiddleware>();
app.UseMiddleware<SecurityHeadersMiddleware>();
app.UsePandaCountRequestLogging();
app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseMiddleware<AccessTokenMiddleware>();

app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        // index.html sempre rivalidato, così un nuovo deploy del frontend si vede subito.
        if (ctx.File.Name == "index.html") ctx.Context.Response.Headers.CacheControl = "no-cache";
    },
});

app.MapOpenApi();
app.MapGet("/openapi/{**rest}", () => Results.NotFound()).ExcludeFromDescription();

app.MapGet("/healthz", async (PandaCountDbContext db, CancellationToken ct) =>
    {
        try
        {
            return await db.Database.CanConnectAsync(ct)
                ? Results.Text("ok")
                : Results.Text("database non raggiungibile", statusCode: StatusCodes.Status503ServiceUnavailable);
        }
        catch (Exception)
        {
            return Results.Text("database non raggiungibile", statusCode: StatusCodes.Status503ServiceUnavailable);
        }
    })
    .WithName("Health")
    .WithTags("Sistema")
    .WithSummary("200 se il database risponde, 503 altrimenti. Non richiede il token.")
    .Produces<string>(StatusCodes.Status200OK, "text/plain")
    .Produces<string>(StatusCodes.Status503ServiceUnavailable, "text/plain");

app.MapPandaCountApi();

// Fallback SPA: tutto ciò che non è /api, /healthz, /openapi o un file serve index.html (anche /g/{token}).
app.MapFallbackToFile("index.html", new StaticFileOptions
{
    OnPrepareResponse = ctx => ctx.Context.Response.Headers.CacheControl = "no-cache",
});

app.Run();

public partial class Program;
