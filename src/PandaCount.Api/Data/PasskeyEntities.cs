namespace PandaCount.Api.Data;

// Passkey (WebAuthn) facoltative per membro. Un membro con almeno una credenziale è "protetto":
// l'header X-PandaCount-Member con il suo id vale solo insieme a una sessione verificata.

/// <summary>Credenziale WebAuthn di un membro. Un membro può averne più di una (un dispositivo ciascuna, o sincronizzate).</summary>
public class PasskeyCredential
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    /// <summary>Id della credenziale scelto dall'autenticatore (unico in tutta l'istanza).</summary>
    public byte[] CredentialId { get; set; } = [];

    /// <summary>Chiave pubblica in formato COSE. Non è un segreto, ma non esce mai dall'API né finisce nei log.</summary>
    public byte[] PublicKey { get; set; } = [];

    /// <summary>Ultimo contatore di firme visto (0 per le passkey sincronizzate, che non lo usano).</summary>
    public long SignCount { get; set; }

    /// <summary>Etichetta scelta da chi la registra (es. "Telefono").</summary>
    public string Name { get; set; } = "";

    /// <summary>Trasporti dichiarati dal browser (es. "internal,hybrid"), riproposti all'accesso.</summary>
    public string? Transports { get; set; }

    /// <summary>La credenziale può essere sincronizzata (flag BE).</summary>
    public bool IsBackupEligible { get; set; }

    /// <summary>La credenziale risulta sincronizzata (flag BS).</summary>
    public bool IsBackedUp { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset? LastUsedAt { get; set; }
}

/// <summary>
/// Challenge di una cerimonia WebAuthn in corso. Monouso: la riga viene cancellata quando la cerimonia
/// si conclude (anche se la verifica fallisce) e scade dopo pochi minuti.
/// </summary>
public class PasskeyChallenge
{
    public const string Register = "register";
    public const string Login = "login";

    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    /// <summary><see cref="Register"/> oppure <see cref="Login"/>.</summary>
    public string Kind { get; set; } = "";

    /// <summary>Le opzioni mandate al browser (contengono la challenge), come le ha serializzate la libreria.</summary>
    public string OptionsJson { get; set; } = "";

    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
}

/// <summary>
/// Sessione ottenuta con la verifica di una passkey: lega un cookie a gruppo + membro. In database c'è solo
/// l'hash SHA-256 del valore del cookie. Sparisce con la credenziale che l'ha aperta (cascade), con il reset
/// dall'amministrazione e con la rotazione del link.
/// </summary>
public class PasskeySession
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    public Guid CredentialId { get; set; }
    public PasskeyCredential? Credential { get; set; }

    public byte[] TokenHash { get; set; } = [];

    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
}
