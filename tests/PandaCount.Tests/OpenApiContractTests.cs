using System.Text;
using System.Text.Json;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

public class OpenApiContractTests
{
    /// <summary>
    /// Il documento OpenAPI è il contratto del frontend: docs/openapi.json deve essere aggiornato.
    /// Per rigenerarlo: UPDATE_OPENAPI=1 dotnet test --filter OpenApiContractTests
    /// </summary>
    [Fact]
    public async Task Committed_openapi_document_is_up_to_date()
    {
        await using var app = new TestApp();
        var actual = (await app.Anonymous().GetStringAsync("/openapi/v1.json")).Replace("\r\n", "\n").TrimEnd() + "\n";
        var path = Path.Combine(RepoPaths.Root, "docs", "openapi.json");

        if (Environment.GetEnvironmentVariable("UPDATE_OPENAPI") == "1")
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllTextAsync(path, actual, new UTF8Encoding(false));
        }

        Assert.True(File.Exists(path), "Manca docs/openapi.json: lancia i test con UPDATE_OPENAPI=1.");
        var committed = (await File.ReadAllTextAsync(path)).Replace("\r\n", "\n");
        Assert.True(committed == actual, "docs/openapi.json non è aggiornato: lancia i test con UPDATE_OPENAPI=1 e committa il file.");
    }

    [Fact]
    public async Task Openapi_document_is_complete()
    {
        await using var app = new TestApp();
        using var doc = JsonDocument.Parse(await app.Anonymous().GetStringAsync("/openapi/v1.json"));
        var root = doc.RootElement;
        var operationIds = new List<string>();
        foreach (var path in root.GetProperty("paths").EnumerateObject())
        {
            foreach (var op in path.Value.EnumerateObject().Where(o => o.Name is "get" or "post" or "put" or "delete"))
            {
                Assert.True(op.Value.TryGetProperty("operationId", out var id), $"{op.Name} {path.Name} senza operationId");
                operationIds.Add(id.GetString()!);
                var responses = op.Value.GetProperty("responses");
                Assert.True(responses.EnumerateObject().Any(r => r.Name.StartsWith('2')), $"{path.Name} senza risposta 2xx");
                if (path.Name.StartsWith("/api/"))
                    Assert.True(responses.TryGetProperty("401", out _), $"{op.Name} {path.Name} senza 401");
            }
        }
        Assert.Equal(operationIds.Count, operationIds.Distinct().Count());
        Assert.Contains("ListEntries", operationIds);
        Assert.Contains("AdminCreateGroup", operationIds);

        var schemas = root.GetProperty("components").GetProperty("schemas");
        var entryType = schemas.GetProperty("EntryType");
        Assert.Equal(["expense", "transfer", "income"], entryType.GetProperty("enum").EnumerateArray().Select(e => e.GetString()));
        var entryDto = schemas.GetProperty("EntryDto");
        Assert.Contains("totalCents", entryDto.GetProperty("required").EnumerateArray().Select(e => e.GetString()));
        Assert.True(root.GetProperty("components").GetProperty("securitySchemes").TryGetProperty("LinkToken", out _));
    }
}
