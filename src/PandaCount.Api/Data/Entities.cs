using PandaCount.Shared;

namespace PandaCount.Api.Data;

// Entità persistite. Gli importi sono sempre centesimi interi (bigint), mai double.

public class Group
{
    public Guid Id { get; set; }
    public string Name { get; set; } = "";
    public string Currency { get; set; } = "EUR";

    /// <summary>
    /// Hash SHA-256 del token del link (32 byte). Il token in chiaro non si salva mai:
    /// esiste solo nella risposta di creazione o rotazione.
    /// </summary>
    public byte[] AccessTokenHash { get; set; } = [];

    public DateTimeOffset TokenRotatedAt { get; set; }

    /// <summary>Un gruppo archiviato è in sola lettura.</summary>
    public DateTimeOffset? ArchivedAt { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
}

public class Member
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Group? Group { get; set; }

    /// <summary>Nome univoco nel gruppo.</summary>
    public string Name { get; set; } = "";

    /// <summary>Un membro con movimenti non si cancella: si archivia.</summary>
    public DateTimeOffset? ArchivedAt { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
}

public class Entry
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Group? Group { get; set; }

    public DateOnly Date { get; set; }

    /// <summary>Tipo di movimento; in database come stringa (expense, transfer, income).</summary>
    public EntryType Type { get; set; }

    public string Description { get; set; } = "";
    public string? Category { get; set; }

    public Guid PaidById { get; set; }
    public Member? PaidBy { get; set; }

    public long TotalCents { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }

    /// <summary>Cancellazione logica: il movimento resta ed è ripristinabile.</summary>
    public DateTimeOffset? DeletedAt { get; set; }

    public List<EntryShare> Shares { get; set; } = [];
}

public class EntryShare
{
    public Guid EntryId { get; set; }
    public Entry? Entry { get; set; }

    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    public long AmountCents { get; set; }
}

/// <summary>
/// Registro append-only di tutto quello che succede. Scritto nella stessa transazione
/// della modifica; un trigger in database impedisce UPDATE e DELETE.
/// </summary>
public class AuditEvent
{
    public long Id { get; set; }
    public Guid GroupId { get; set; }

    /// <summary>Quando è successo (colonna created_at, usata anche dagli script di backup).</summary>
    public DateTimeOffset CreatedAt { get; set; }

    /// <summary>Nome del membro scelto in "Chi sei?" al momento della modifica, oppure "anonimo" (o "admin" per le azioni di amministrazione).</summary>
    public string Actor { get; set; } = "";

    public Guid? ActorMemberId { get; set; }

    /// <summary>
    /// True se l'attore è un membro protetto da passkey e la richiesta aveva una sessione verificata:
    /// in quel caso il nome non è solo dichiarato.
    /// </summary>
    public bool ActorVerified { get; set; }

    public AuditAction Action { get; set; }
    public AuditEntityType EntityType { get; set; }
    public string? EntityId { get; set; }

    /// <summary>Snapshot JSON (jsonb) prima della modifica.</summary>
    public string? Before { get; set; }

    /// <summary>Snapshot JSON (jsonb) dopo la modifica.</summary>
    public string? After { get; set; }
}
