using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

/// <summary>
/// Riga del formato JSON esportato da Tricount (un array di questi oggetti).
/// Gli importi sono decimali in euro, come nel file originale; usare sempre <see cref="decimal"/>.
/// <c>type</c>: <c>expense</c>, <c>income</c>, <c>transfer</c> oppure <c>reimbursement</c> (il file dei rimborsi
/// di Tricount: chi sta in <c>paid_by</c> ha dato i soldi ai membri in <c>shares</c>; in PandaCount è un transfer).
/// </summary>
public sealed class TricountEntry
{
    [JsonPropertyName("date")] public required string Date { get; set; }
    [JsonPropertyName("type")] public required string Type { get; set; }
    [JsonPropertyName("description")] public required string Description { get; set; }
    [JsonPropertyName("category")] public string? Category { get; set; }
    [JsonPropertyName("paid_by")] public required string PaidBy { get; set; }

    [JsonPropertyName("total"), Range(0, Limits.MaxAmountCents / 100)]
    public required decimal Total { get; set; }

    [JsonPropertyName("shares")] public required Dictionary<string, decimal> Shares { get; set; }

    /// <summary>
    /// Solo negli export di PandaCount, per i movimenti in valuta estera: valuta originale (ISO 4217), totale e quote
    /// nella valuta originale, cambio usato. <c>total</c> e <c>shares</c> restano nella valuta del gruppo.
    /// I quattro campi ci sono tutti o nessuno; i file di Tricount non li hanno.
    /// </summary>
    [JsonPropertyName("original_currency"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? OriginalCurrency { get; set; }

    [JsonPropertyName("original_total"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public decimal? OriginalTotal { get; set; }

    [JsonPropertyName("exchange_rate"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public decimal? ExchangeRate { get; set; }

    [JsonPropertyName("original_shares"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<string, decimal>? OriginalShares { get; set; }

    /// <summary>Solo negli export di PandaCount con includeDeleted=true: movimento cancellato. L'import lo salta.</summary>
    [JsonPropertyName("deleted"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Deleted { get; set; }
}
