using Microsoft.AspNetCore.Http.Features;
using Microsoft.EntityFrameworkCore;
using PandaCount.Api.Data;
using PandaCount.Api.Endpoints;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using Serilog;

var builder = WebApplication.CreateBuilder(args);

// Configurazione solo da appsettings e variabili d'ambiente; i controlli bloccanti partono subito.
StartupInitializer.ValidateConfiguration(builder.Configuration, builder.Environment);

// Log: Serilog configurato da appsettings/variabili d'ambiente (Serilog__MinimumLevel__Default, ...).
builder.Services.AddSerilog((services, lc) => Logging.Configure(lc, builder.Configuration, builder.Environment, services),
    preserveStaticLogger: true);

builder.WebHost.ConfigureKestrel(k =>
{
    k.AddServerHeader = false;
    k.Limits.MaxRequestBodySize = BodySizeLimitMiddleware.DefaultLimit; // 1 MB; l'import ha un limite dedicato di 5 MB
});
builder.Services.Configure<FormOptions>(o =>
{
    o.MultipartBodyLengthLimit = ImportService.MaxFileBytes;
    // Il file dell'import resta in memoria: niente file temporanei (filesystem in sola lettura).
    o.MemoryBufferThreshold = (int)ImportService.MaxFileBytes + 64 * 1024;
});

builder.Services.AddDbContext<PandaCountDbContext>(o => o.UseNpgsql(
    builder.Configuration.GetConnectionString("PandaCount"),
    npgsql => npgsql.MigrationsHistoryTable(PandaCountDbContext.MigrationsHistoryTable, "public")));

builder.Services.ConfigureHttpJsonOptions(o =>
{
    // Lo schema OpenAPI riflette required/nullable reali, e il server li fa rispettare in ingresso.
    o.SerializerOptions.RespectNullableAnnotations = true;
    o.SerializerOptions.RespectRequiredConstructorParameters = true;
    // Numeri solo come numeri JSON (niente stringhe): lo schema OpenAPI resta "integer" e non "integer | string".
    o.SerializerOptions.NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.Strict;
});
builder.Services.AddProblemDetails();
builder.Services.AddExceptionHandler<ApiProblemExceptionHandler>();
builder.Services.AddPandaCountOpenApi();
builder.Services.AddPandaCountRateLimiting();
builder.Services.AddPandaCountRequestTimeouts();
builder.Services.AddPandaCountForwardedHeaders(builder.Configuration);

builder.Services.Configure<AccessOptions>(builder.Configuration.GetSection("Access"));
builder.Services.Configure<AdminOptions>(builder.Configuration.GetSection("Admin"));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<FailedAccessLimiter>();
builder.Services.AddScoped<GroupContext>();
builder.Services.AddScoped<RequestActor>();
builder.Services.AddScoped<AuditWriter>();
builder.Services.AddScoped<EntryService>();
builder.Services.AddScoped<MemberService>();
builder.Services.AddScoped<MemberKeyService>();
builder.Services.AddScoped<BalanceService>();
builder.Services.AddScoped<StatsService>();
builder.Services.AddScoped<AuditService>();
builder.Services.AddScoped<ImportService>();
builder.Services.AddScoped<ExportService>();
builder.Services.AddScoped<GroupService>();
builder.Services.AddScoped<AdminService>();
builder.Services.AddScoped<BackupService>();
builder.Services.AddScoped<RevertService>();

var app = builder.Build();

await StartupInitializer.MigrateAsync(app.Services);

// Prima di tutto il resto: un eventuale token nel percorso non deve arrivare ai log.
app.UseMiddleware<SecretPathMaskingMiddleware>();
// Header di sicurezza e no-store per /api su ogni risposta, anche quelle generate dai middleware successivi.
app.UseMiddleware<SecurityHeadersMiddleware>();
app.UseForwardedHeaders();
app.UsePandaCountRequestLogging();
app.UseExceptionHandler();
app.UseStatusCodePages();

app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        // index.html e i file del service worker sempre rivalidati, così un nuovo deploy del frontend si vede subito.
        if (StaticFileCaching.MustRevalidate(ctx.File.Name)) ctx.Context.Response.Headers.CacheControl = "no-cache";
    },
});

app.UseRouting();
app.UseRateLimiter();
app.UseRequestTimeouts();
app.UseMiddleware<BodySizeLimitMiddleware>();
app.UseMiddleware<AccessTokenMiddleware>();

// OpenAPI solo in sviluppo (o con OpenApi__Enabled=true); la copia di riferimento è docs/openapi.json.
if (app.Configuration.GetValue<bool?>("OpenApi:Enabled") ?? app.Environment.IsDevelopment())
    app.MapOpenApi();
app.Map("/openapi/{**rest}", () => Results.NotFound()).ExcludeFromDescription();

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
    .WithSummary("200 se il database risponde, 503 altrimenti. Non richiede token.")
    .Produces<string>(StatusCodes.Status200OK, "text/plain")
    .Produces<string>(StatusCodes.Status503ServiceUnavailable, "text/plain");

app.MapPandaCountApi();

// Fallback SPA: tutto ciò che non è /api, /healthz, /openapi o un file serve index.html (anche /g).
app.MapFallbackToFile("index.html", new StaticFileOptions
{
    OnPrepareResponse = ctx => ctx.Context.Response.Headers.CacheControl = "no-cache",
});

app.Run();

public partial class Program;
