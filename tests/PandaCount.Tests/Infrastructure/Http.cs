using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using PandaCount.Shared;

namespace PandaCount.Tests.Infrastructure;

/// <summary>
/// Helper HTTP comuni ai test: corpi JSON, letture di problem details e degli errori di validazione,
/// liste di membri e storico. Pensati per <c>using static PandaCount.Tests.Infrastructure.Http;</c>.
/// </summary>
public static class Http
{
    /// <summary>Corpo JSON già serializzato (per inviare testo arbitrario, anche non valido).</summary>
    public static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    /// <summary>Corpo di una risposta problem details; verifica il content type.</summary>
    public static async Task<JsonElement> ProblemAsync(HttpResponseMessage res)
    {
        Assert.Equal("application/problem+json", res.Content.Headers.ContentType?.MediaType);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        return doc.RootElement.Clone();
    }

    /// <summary>Campo <c>code</c> di una risposta problem details, se c'è.</summary>
    public static async Task<string?> ProblemCodeAsync(HttpResponseMessage res) =>
        (await ProblemAsync(res)).TryGetProperty("code", out var code) ? code.GetString() : null;

    /// <summary>Errori di validazione del 400, per campo; verifica che la risposta sia un 400.</summary>
    public static async Task<Dictionary<string, string[]>> ValidationErrorsAsync(HttpResponseMessage res)
    {
        var text = await res.Content.ReadAsStringAsync();
        Assert.True(res.StatusCode == HttpStatusCode.BadRequest, $"Atteso 400, ricevuto {(int)res.StatusCode}: {text}");
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.GetProperty("errors").EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value.EnumerateArray().Select(x => x.GetString()!).ToArray());
    }

    /// <summary>Messaggi di validazione del 400, tutti insieme (uno per riga).</summary>
    public static async Task<string> ValidationMessagesAsync(HttpResponseMessage res) =>
        string.Join("\n", (await ValidationErrorsAsync(res)).Values.SelectMany(m => m));

    /// <summary>Membri del gruppo visti dal client indicato.</summary>
    public static async Task<List<MemberDto>> MembersAsync(HttpClient c) =>
        (await c.GetFromJsonAsync<List<MemberDto>>("/api/members"))!;

    /// <summary>Membri del gruppo (client del gruppo senza membro).</summary>
    public static Task<List<MemberDto>> MembersAsync(TestGroup g) => MembersAsync(g.Client());

    /// <summary>Eventi dello storico visti dal client indicato, dal più recente (una pagina da 500).</summary>
    public static async Task<List<AuditEventDto>> AuditAsync(HttpClient c, string query = "") =>
        (await c.GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?pageSize=500" + query))!.Items.ToList();

    /// <summary>Eventi dello storico del gruppo, dal più recente.</summary>
    public static Task<List<AuditEventDto>> AuditAsync(TestGroup g, string query = "") => AuditAsync(g.Client(), query);
}
