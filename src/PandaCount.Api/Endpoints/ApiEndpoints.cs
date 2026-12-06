using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Mvc;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>
/// Tutti gli endpoint <c>/api/*</c>. Ogni endpoint ha un operationId stabile (WithName)
/// perché il client TypeScript del frontend viene generato dall'OpenAPI.
/// </summary>
public static class ApiEndpoints
{
    private const string Csv = "text/csv";

    public static void MapPandaCountApi(this IEndpointRouteBuilder app)
    {
        var api = app.MapGroup("/api")
            .ProducesProblem(StatusCodes.Status401Unauthorized)
            .ProducesProblem(StatusCodes.Status429TooManyRequests);

        // Endpoint del gruppo (token del link): 400 se l'header X-PandaCount-Member non è valido, 403 se quel membro
        // ha il nome protetto e manca la sua chiave, 409 sulle scritture se il gruppo è archiviato.
        // Li risponde AccessTokenMiddleware.
        var tenant = api.MapGroup("");
        DeclareGroupProblems(tenant);

        MapGroup(tenant.MapGroup("").WithTags("Gruppo"));
        MapMembers(tenant.MapGroup("/members").WithTags("Membri"));
        MapMemberKeys(tenant.MapGroup("/members/{id:guid}/keys").WithTags("Nomi protetti"));
        MapEntries(tenant.MapGroup("/entries").WithTags("Movimenti"));
        MapBalances(tenant.MapGroup("").WithTags("Saldi"));
        tenant.MapGroup("/stats").WithTags("Statistiche").MapStats();
        MapAudit(tenant.MapGroup("/audit").WithTags("Storico"));
        MapImportExport(tenant.MapGroup("").WithTags("Import ed export").RequireRateLimiting(RateLimits.ImportExport));
        MapAdmin(api.MapGroup("/admin/groups").WithTags("Amministrazione"));
        MapAdminMembers(api.MapGroup("/admin/groups").WithTags("Amministrazione"));
        api.MapGroup("/admin/groups").WithTags("Amministrazione").MapBackup();
        api.MapRevertEndpoints(tenant);

        // Qualsiasi altro /api/* risponde 404 (e non l'index.html del frontend).
        api.Map("/{**rest}", () => TypedResults.Problem(statusCode: StatusCodes.Status404NotFound, title: "Endpoint inesistente."))
            .ExcludeFromDescription();
    }

    /// <summary>Dichiara nell'OpenAPI le risposte comuni a tutti gli endpoint del gruppo (dopo le dichiarazioni dei singoli endpoint).</summary>
    private static void DeclareGroupProblems(IEndpointConventionBuilder g) => g.Finally(b =>
    {
        bool Has(int status) => b.Metadata.OfType<Microsoft.AspNetCore.Http.Metadata.IProducesResponseTypeMetadata>().Any(m => m.StatusCode == status);
        string[] problemJson = ["application/problem+json"];
        if (!Has(StatusCodes.Status400BadRequest))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status400BadRequest, typeof(ProblemDetails), problemJson));
        if (!Has(StatusCodes.Status403Forbidden))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status403Forbidden, typeof(ProblemDetails), problemJson));
        var writes = b.Metadata.OfType<HttpMethodMetadata>().SelectMany(m => m.HttpMethods)
            .Any(m => !HttpMethods.IsGet(m) && !HttpMethods.IsHead(m));
        if (writes && !Has(StatusCodes.Status409Conflict))
            b.Metadata.Add(new ProducesResponseTypeMetadata(StatusCodes.Status409Conflict, typeof(ProblemDetails), problemJson));
    });

    private static void MapGroup(RouteGroupBuilder g)
    {
        g.MapGet("/me", (GroupService s, CancellationToken ct) => s.GetMeAsync(ct))
            .WithName("GetMe")
            .WithSummary("Gruppo corrente e membro scelto in \"Chi sei?\" (header X-PandaCount-Member).")
            .ProducesProblem(StatusCodes.Status400BadRequest);

    }

    private static void MapMembers(RouteGroupBuilder g)
    {
        g.MapGet("/", (MemberService s, CancellationToken ct, bool includeArchived = true) => s.ListAsync(includeArchived, ct))
            .WithName("ListMembers")
            .WithSummary("Elenco dei membri, ordinati per nome.");

        g.MapGet("/{id:guid}", (Guid id, MemberService s, CancellationToken ct) => s.GetAsync(id, ct))
            .WithName("GetMember")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Created<MemberDto>> (CreateMemberRequest req, MemberService s, CancellationToken ct) =>
            {
                var m = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/members/{m.Id}", m);
            })
            .WithName("CreateMember")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapPut("/{id:guid}", (Guid id, UpdateMemberRequest req, MemberService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("UpdateMember")
            .WithSummary("Rinomina e/o archivia un membro (i campi null restano invariati). Un membro protetto lo modifica solo chi ne ha la chiave (403).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, MemberService s, CancellationToken ct) =>
            {
                await s.DeleteAsync(id, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteMember")
            .WithSummary("Cancella un membro senza movimenti; con movimenti risponde 409 (va archiviato). Un membro protetto lo elimina solo chi ne ha la chiave (403).")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);
    }

    private static void MapMemberKeys(RouteGroupBuilder g)
    {
        g.MapGet("/", (Guid id, MemberKeyService s, CancellationToken ct) => s.ListAsync(id, ct))
            .WithName("ListMemberKeys")
            .WithSummary("Chiavi del membro (dispositivi e link personali non usati), senza valori. Solo con una chiave valida di quel membro; vuoto se il nome non è protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Results<Created<MemberKeyDto>, Ok<MemberKeyDto>>> (
                Guid id,
                RegisterMemberKeyRequest req,
                [FromHeader(Name = PandaCountHeaders.NewMemberKey)] string? newKey,
                [FromHeader(Name = PandaCountHeaders.MemberKey)] string? memberKey,
                HttpContext http,
                MemberKeyService s,
                CancellationToken ct) =>
            {
                var (key, created) = await s.RegisterAsync(id, req, newKey, memberKey, http, ct);
                return created ? TypedResults.Created($"/api/members/{id}/keys/{key.Id}", key) : TypedResults.Ok(key);
            })
            .WithName("RegisterMemberKey")
            .WithSummary("Registra una chiave per il membro: protegge il nome, aggiunge un dispositivo o crea un link personale.")
            .WithDescription("La chiave nuova (43 caratteri base64url, 256 bit generati dal dispositivo) va nell'header X-PandaCount-New-Member-Key: " +
                             "il server ne salva solo l'hash SHA-256. La prima chiave di un nome la registra chiunque abbia il link del gruppo. " +
                             "Se il nome è già protetto serve una sua chiave valida (X-PandaCount-Member + X-PandaCount-Member-Key), oppure, " +
                             "senza X-PandaCount-Member, la chiave di un link personale in X-PandaCount-Member-Key: vale una volta sola e viene " +
                             "sostituita dalla chiave nuova. kind \"link\" crea la chiave di un link personale (scade dopo 7 giorni). " +
                             "200 se la stessa chiave era già registrata (richiesta ripetuta).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{keyId:guid}", async Task<NoContent> (Guid id, Guid keyId, MemberKeyService s, CancellationToken ct) =>
            {
                await s.RemoveAsync(id, keyId, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteMemberKey")
            .WithSummary("Il membro toglie una sua chiave (serve una sua chiave valida). Tolto l'ultimo dispositivo, il nome non è più protetto.")
            .ProducesProblem(StatusCodes.Status404NotFound);
    }

    private static void MapEntries(RouteGroupBuilder g)
    {
        g.MapGet("/", ([AsParameters] EntryFilter filter, EntryService s, CancellationToken ct, int page = 1, int pageSize = 50) =>
                s.ListAsync(filter, page, pageSize, ct))
            .WithName("ListEntries")
            .WithSummary("Movimenti più recenti per primi, con filtri e paginazione (pageSize massimo 500).");

        g.MapGet("/monthly-totals", ([AsParameters] EntryFilter filter, EntryService s, CancellationToken ct) =>
                s.MonthlyTotalsAsync(filter, ct))
            .WithName("ListMonthlyTotals")
            .WithSummary("Totale delle spese per mese (non cancellate), con gli stessi filtri dell'elenco; mesi più recenti per primi.");

        g.MapGet("/categories", (EntryService s, CancellationToken ct) => s.CategoriesAsync(ct))
            .WithName("ListCategories")
            .WithSummary("Categorie già usate nei movimenti.");

        g.MapGet("/currencies", (EntryService s, CancellationToken ct) => s.CurrenciesAsync(ct))
            .WithName("ListEntryCurrencies")
            .WithSummary("Valute originali già usate nei movimenti del gruppo, con l'ultimo cambio usato (la più recente per prima).");

        g.MapGet("/{id:guid}", (Guid id, EntryService s, CancellationToken ct) => s.GetAsync(id, ct))
            .WithName("GetEntry")
            .ProducesProblem(StatusCodes.Status404NotFound);

        g.MapPost("/", async Task<Created<EntryDto>> (EntryRequest req, EntryService s, CancellationToken ct) =>
            {
                var e = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/entries/{e.Id}", e);
            })
            .WithName("CreateEntry")
            .ProducesValidationProblem();

        g.MapPut("/{id:guid}", (Guid id, EntryRequest req, EntryService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("UpdateEntry")
            .WithSummary("Modifica un movimento. Con expectedVersion diversa dalla versione attuale risponde 409 con code entry_conflict.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, EntryService s, CancellationToken ct, int? expectedVersion = null) =>
            {
                await s.DeleteAsync(id, expectedVersion, ct);
                return TypedResults.NoContent();
            })
            .WithName("DeleteEntry")
            .WithSummary("Cancellazione logica (ripristinabile). Con expectedVersion diversa dalla versione attuale risponde 409 con code entry_conflict.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapPost("/{id:guid}/restore", (Guid id, EntryService s, CancellationToken ct) => s.RestoreAsync(id, ct))
            .WithName("RestoreEntry")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict);

        g.MapGet("/{id:guid}/history", (Guid id, EntryService s, CancellationToken ct) => s.HistoryAsync(id, ct))
            .WithName("GetEntryHistory")
            .WithSummary("Eventi dello storico del movimento, dal più vecchio.")
            .ProducesProblem(StatusCodes.Status404NotFound);
    }

    private static void MapBalances(RouteGroupBuilder g)
    {
        g.MapGet("/balances", (BalanceService s, CancellationToken ct) => s.GetBalancesAsync(ct))
            .WithName("GetBalances")
            .WithSummary("Saldo di ogni membro (pagato meno dovuto); la somma è sempre zero.");

        g.MapGet("/settlements", (BalanceService s, CancellationToken ct) => s.GetSettlementsAsync(ct))
            .WithName("GetSettlements")
            .WithSummary("Rimborsi suggeriti. Per segnarne uno come pagato crea un movimento transfer: pagante = from, quota = to.");
    }

    private static void MapAudit(RouteGroupBuilder g)
    {
        g.MapGet("/", ([AsParameters] AuditFilter filter, AuditService s, CancellationToken ct, int page = 1, int pageSize = 50) =>
                s.ListAsync(filter, page, pageSize, ct))
            .WithName("ListAuditEvents")
            .WithSummary("Storico delle modifiche, dal più recente.");
    }

    private static void MapImportExport(RouteGroupBuilder g)
    {
        g.MapPost("/import/tricount", ImportTricount)
            .WithName("ImportTricount")
            .WithSummary("Importa il JSON esportato da Tricount (corpo JSON, oppure multipart con uno o più file nel campo 'file').")
            .WithDescription("Si possono inviare insieme il file delle spese e quello dei rimborsi (type \"reimbursement\", salvati come transfer): " +
                             "anteprima e transazione sono uniche, il limite di 5 MB vale per la somma dei file. " +
                             "Con dryRun=true non salva nulla e restituisce l'anteprima. Con errori risponde 422 e non importa niente. " +
                             "Le righe con \"deleted\": true si saltano e si contano in skippedDeleted.")
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge)
            .ProducesProblem(StatusCodes.Status415UnsupportedMediaType)
            .WithMetadata(new RequestSizeLimitAttribute(ImportService.MaxFileBytes))
            .WithRequestTimeout(RequestTimeouts.Import)
            .DisableAntiforgery();

        g.MapGet("/export/entries.json", async ([AsParameters] EntryFilter filter, ExportService s, ILogger<ExportService> log, CancellationToken ct) =>
            {
                var bytes = await s.EntriesJsonAsync(filter, ct);
                log.LogInformation("Export movimenti JSON ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, "application/json", FileName("movimenti", "json"));
            })
            .WithName("ExportEntriesJson")
            .WithSummary("Movimenti nello stesso formato dell'import Tricount (importi decimali); i movimenti in valuta estera hanno in più valuta, importi originali e cambio.")
            .Produces<List<TricountEntry>>(StatusCodes.Status200OK, "application/json");

        g.MapGet("/export/entries.csv", async ([AsParameters] EntryFilter filter, ExportService s, ILogger<ExportService> log, CancellationToken ct) =>
            {
                var bytes = await s.EntriesCsvAsync(filter, ct);
                log.LogInformation("Export movimenti CSV ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, Csv + "; charset=utf-8", FileName("movimenti", "csv"));
            })
            .WithName("ExportEntriesCsv")
            .WithSummary("Una riga per movimento, una colonna per membro; separatore ';' e BOM UTF-8.")
            .Produces(StatusCodes.Status200OK, contentType: Csv); // schema string/binary: vedi OpenApiSetup

        g.MapGet("/export/audit.json", async ([AsParameters] AuditFilter filter, ExportService s, ILogger<ExportService> log, CancellationToken ct) =>
            {
                var bytes = await s.AuditJsonAsync(filter, ct);
                log.LogInformation("Export storico JSON ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, "application/json", FileName("storico", "json"));
            })
            .WithName("ExportAuditJson")
            .Produces<List<AuditEventDto>>(StatusCodes.Status200OK, "application/json");

        g.MapGet("/export/audit.csv", async ([AsParameters] AuditFilter filter, ExportService s, ILogger<ExportService> log, CancellationToken ct) =>
            {
                var bytes = await s.AuditCsvAsync(filter, ct);
                log.LogInformation("Export storico CSV ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, Csv + "; charset=utf-8", FileName("storico", "csv"));
            })
            .WithName("ExportAuditCsv")
            .Produces(StatusCodes.Status200OK, contentType: Csv); // schema string/binary: vedi OpenApiSetup
    }

    private static void MapAdmin(RouteGroupBuilder g)
    {
        g.MapGet("/", (AdminService s, CancellationToken ct) => s.ListAsync(ct))
            .WithName("AdminListGroups")
            .WithSummary("Elenco dei gruppi con numero di membri e movimenti e ultima attività.")
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/", async Task<Created<CreatedGroupDto>> (CreateGroupRequest req, AdminService s, CancellationToken ct) =>
            {
                var created = await s.CreateAsync(req, ct);
                return TypedResults.Created($"/api/admin/groups/{created.Group.Id}", created);
            })
            .WithName("AdminCreateGroup")
            .WithSummary("Crea un gruppo e restituisce il suo link. Il token in chiaro compare solo in questa risposta.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPut("/{id:guid}", (Guid id, UpdateGroupRequest req, AdminService s, CancellationToken ct) => s.UpdateAsync(id, req, ct))
            .WithName("AdminUpdateGroup")
            .WithSummary("Rinomina e/o archivia un gruppo (archiviato = sola lettura), o ne corregge la valuta (gli importi non vengono convertiti).")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapPost("/{id:guid}/rotate-token", (Guid id, AdminService s, CancellationToken ct) => s.RotateTokenAsync(id, ct))
            .WithName("AdminRotateGroupToken")
            .WithSummary("Genera un nuovo link; quello vecchio smette subito di funzionare. Le chiavi dei dispositivi restano, i link personali non usati decadono.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapDelete("/{id:guid}", async Task<NoContent> (Guid id, [FromBody] DeleteGroupRequest req, AdminService s, CancellationToken ct) =>
            {
                await s.DeleteAsync(id, req, ct);
                return TypedResults.NoContent();
            })
            .WithName("AdminDeleteGroup")
            .WithSummary("Cancella il gruppo con tutti i dati. Nel corpo va ripetuto il nome esatto del gruppo.")
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }

    private static void MapAdminMembers(RouteGroupBuilder g)
    {
        g.MapGet("/{id:guid}/members", (Guid id, MemberKeyService s, CancellationToken ct) => s.AdminListMembersAsync(id, ct))
            .WithName("AdminListGroupMembers")
            .WithSummary("Membri di un gruppo con il numero di dispositivi che ne proteggono il nome.")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        g.MapDelete("/{id:guid}/members/{memberId:guid}/keys", async Task<NoContent> (Guid id, Guid memberId, MemberKeyService s, CancellationToken ct) =>
            {
                await s.AdminResetAsync(id, memberId, ct);
                return TypedResults.NoContent();
            })
            .WithName("AdminResetMemberKeys")
            .WithSummary("Azzera le chiavi di un membro: il nome torna non protetto e i dispositivi che lo usavano tornano a \"Chi sei?\".")
            .ProducesProblem(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
    }

    private static async Task<Results<Ok<ImportResultDto>, UnprocessableEntity<ImportResultDto>, ProblemHttpResult>> ImportTricount(
        HttpRequest request, ImportService importer, ILogger<ImportService> log, CancellationToken ct, bool dryRun = false)
    {
        ImportResultDto result;
        if (request.HasFormContentType)
        {
            // Uno o più file (es. spese + rimborsi di Tricount): un'unica anteprima e un'unica transazione.
            // Il limite di 5 MB vale per l'intera richiesta, cioè per la somma dei file.
            var form = await request.ReadFormAsync(ct);
            if (form.Files.Count == 0)
                return TypedResults.Problem(statusCode: StatusCodes.Status400BadRequest, title: "Nessun file nella richiesta (campo 'file').");
            var streams = new List<Stream>();
            try
            {
                var files = new List<ImportFile>();
                foreach (var f in form.Files)
                {
                    var stream = f.OpenReadStream();
                    streams.Add(stream);
                    files.Add(new ImportFile(string.IsNullOrEmpty(f.FileName) ? f.Name : f.FileName, stream));
                }
                result = await importer.ImportAsync(files, dryRun, ct);
            }
            finally
            {
                foreach (var st in streams) await st.DisposeAsync();
            }
        }
        else if (request.HasJsonContentType())
        {
            result = await importer.ImportAsync(request.Body, dryRun, ct);
        }
        else
        {
            return TypedResults.Problem(statusCode: StatusCodes.Status415UnsupportedMediaType,
                title: "Invia il file come application/json o multipart/form-data.");
        }

        if (result.Errors.Count > 0)
        {
            log.LogInformation("Import Tricount rifiutato: {Errors} errori su {Rows} righe.", result.Errors.Count, result.TotalRows);
            return TypedResults.UnprocessableEntity(result);
        }

        log.LogInformation(
            "Import Tricount {Mode}: {Rows} righe, {ToImport} movimenti, {Duplicates} duplicati, {NewMembers} membri nuovi.",
            dryRun ? "(anteprima)" : "completato", result.TotalRows, result.EntriesToImport, result.Duplicates, result.NewMembers.Count);
        return TypedResults.Ok(result);
    }

    private static string FileName(string what, string ext) =>
        $"pandacount-{what}-{DateTime.Now:yyyyMMdd-HHmm}.{ext}";
}
