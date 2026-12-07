using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Mvc;
using PandaCount.Api.Infrastructure;
using PandaCount.Api.Services;
using PandaCount.Shared;

namespace PandaCount.Api.Endpoints;

/// <summary>Import da Tricount ed export di movimenti e storico (token del link, con un limite di frequenza dedicato).</summary>
public static class ImportExportEndpoints
{
    private const string Csv = "text/csv";

    public static void MapImportExport(this RouteGroupBuilder g)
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

        g.MapGet("/export/entries.json", async ([AsParameters] EntryFilter filter, ExportService s, ILogger<ExportService> log, TimeProvider time, CancellationToken ct) =>
            {
                var bytes = await s.EntriesJsonAsync(filter, ct);
                log.LogInformation("Export movimenti JSON ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, "application/json", FileName("movimenti", "json", time));
            })
            .WithName("ExportEntriesJson")
            .WithSummary("Movimenti nello stesso formato dell'import Tricount (importi decimali); i movimenti in valuta estera hanno in più valuta, importi originali e cambio.")
            .Produces<List<TricountEntry>>(StatusCodes.Status200OK, "application/json");

        g.MapGet("/export/entries.csv", async ([AsParameters] EntryFilter filter, ExportService s, ILogger<ExportService> log, TimeProvider time, CancellationToken ct) =>
            {
                var bytes = await s.EntriesCsvAsync(filter, ct);
                log.LogInformation("Export movimenti CSV ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, Csv + "; charset=utf-8", FileName("movimenti", "csv", time));
            })
            .WithName("ExportEntriesCsv")
            .WithSummary("Una riga per movimento, una colonna per membro; separatore ';' e BOM UTF-8.")
            .Produces(StatusCodes.Status200OK, contentType: Csv); // schema string/binary: vedi OpenApiSetup

        g.MapGet("/export/audit.json", async ([AsParameters] AuditFilter filter, ExportService s, ILogger<ExportService> log, TimeProvider time, CancellationToken ct) =>
            {
                var bytes = await s.AuditJsonAsync(filter, ct);
                log.LogInformation("Export storico JSON ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, "application/json", FileName("storico", "json", time));
            })
            .WithName("ExportAuditJson")
            .Produces<List<AuditEventDto>>(StatusCodes.Status200OK, "application/json");

        g.MapGet("/export/audit.csv", async ([AsParameters] AuditFilter filter, ExportService s, ILogger<ExportService> log, TimeProvider time, CancellationToken ct) =>
            {
                var bytes = await s.AuditCsvAsync(filter, ct);
                log.LogInformation("Export storico CSV ({Bytes} byte).", bytes.Length);
                return TypedResults.File(bytes, Csv + "; charset=utf-8", FileName("storico", "csv", time));
            })
            .WithName("ExportAuditCsv")
            .Produces(StatusCodes.Status200OK, contentType: Csv); // schema string/binary: vedi OpenApiSetup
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

    /// <summary>Nome del file scaricato, con l'ora locale del server (come in passato con DateTime.Now).</summary>
    private static string FileName(string what, string ext, TimeProvider time) =>
        $"pandacount-{what}-{time.GetLocalNow():yyyyMMdd-HHmm}.{ext}";
}
