using System.Text.Json.Serialization;

namespace PandaCount.Shared;

/// <summary>
/// Riga del formato JSON esportato da Tricount (un array di questi oggetti).
/// Gli importi sono decimali in euro, come nel file originale; usare sempre <see cref="decimal"/>.
/// </summary>
public sealed class TricountEntry
{
    [JsonPropertyName("date")] public string Date { get; set; } = "";
    [JsonPropertyName("type")] public string Type { get; set; } = EntryTypes.Expense;
    [JsonPropertyName("description")] public string Description { get; set; } = "";
    [JsonPropertyName("category")] public string? Category { get; set; }
    [JsonPropertyName("paid_by")] public string PaidBy { get; set; } = "";
    [JsonPropertyName("total")] public decimal Total { get; set; }
    [JsonPropertyName("shares")] public Dictionary<string, decimal> Shares { get; set; } = new();
}
