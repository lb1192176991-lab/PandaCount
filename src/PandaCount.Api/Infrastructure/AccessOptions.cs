namespace PandaCount.Api.Infrastructure;

/// <summary>Limiti di accesso a <c>/api</c> (sezione <c>Access</c> della configurazione).</summary>
public sealed class AccessOptions
{
    /// <summary>Tentativi con token sbagliato (gruppo o admin) ammessi per IP ogni minuto; poi 429.</summary>
    public int FailedAttemptsPerMinute { get; set; } = 10;

    /// <summary>Richieste al minuto per singolo token (limite generale).</summary>
    public int RequestsPerMinutePerToken { get; set; } = 600;

    /// <summary>Import ed export al minuto per singolo token.</summary>
    public int ImportExportPerMinute { get; set; } = 20;
}

/// <summary>Amministrazione dell'istanza (sezione <c>Admin</c> della configurazione).</summary>
public sealed class AdminOptions
{
    /// <summary>Segreto dell'istanza per /api/admin/* (almeno 32 caratteri). Obbligatorio fuori da Development.</summary>
    public string? Token { get; set; }
}
