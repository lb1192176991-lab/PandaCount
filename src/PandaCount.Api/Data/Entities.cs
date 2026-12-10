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

    // Dati di pagamento, facoltativi e già validati (vedi PaymentDetails): li vede chiunque abbia il link.

    /// <summary>IBAN senza spazi, in maiuscolo, con il controllo modulo 97 superato.</summary>
    public string? Iban { get; set; }

    /// <summary>Nome del link PayPal.me (solo lettere e cifre).</summary>
    public string? PaypalMe { get; set; }

    /// <summary>Nota libera sui pagamenti (es. «Satispay: 333 1234567»).</summary>
    public string? PaymentNote { get; set; }
}

/// <summary>
/// Chiave segreta di un membro. Con almeno una chiave <c>device</c> il nome è protetto: <c>X-PandaCount-Member</c>
/// vale solo insieme alla chiave. In database c'è solo l'hash SHA-256, come per il token del gruppo.
/// </summary>
public class MemberKey
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    /// <summary>Hash SHA-256 della chiave (32 byte). La chiave in chiaro esiste solo sul dispositivo (o nel link personale).</summary>
    public byte[] KeyHash { get; set; } = [];

    /// <summary>In database come stringa (device, link).</summary>
    public MemberKeyKind Kind { get; set; }

    /// <summary>Nome del dispositivo, facoltativo.</summary>
    public string? Label { get; set; }

    public DateTimeOffset CreatedAt { get; set; }

    /// <summary>Ultimo uso, aggiornato al massimo una volta l'ora.</summary>
    public DateTimeOffset? LastUsedAt { get; set; }

    /// <summary>Scadenza: solo per le chiavi dei link personali.</summary>
    public DateTimeOffset? ExpiresAt { get; set; }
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

    /// <summary>Totale nella valuta del gruppo (per i movimenti in valuta estera: il totale convertito).</summary>
    public long TotalCents { get; set; }

    /// <summary>
    /// Valuta originale (ISO 4217) di un movimento in valuta estera; null se è nella valuta del gruppo.
    /// Valuta, totale originale e cambio sono tutti null o tutti valorizzati (check in database).
    /// </summary>
    public string? OriginalCurrency { get; set; }

    /// <summary>Totale nella valuta originale, in centesimi.</summary>
    public long? OriginalTotalCents { get; set; }

    /// <summary>Unità della valuta del gruppo per 1 unità della valuta originale (numeric(18,8), mai double).</summary>
    public decimal? ExchangeRate { get; set; }

    /// <summary>
    /// Versione: parte da 1 e cresce di 1 a ogni modifica, eliminazione o ripristino. È il token di concorrenza:
    /// l'UPDATE vale solo se in database c'è ancora la versione letta.
    /// </summary>
    public int Version { get; set; } = 1;

    /// <summary>
    /// Chiave di idempotenza (header <c>Idempotency-Key</c>) della richiesta che ha creato il movimento, univoca nel
    /// gruppo; null per i movimenti creati senza (import, ripristino da backup, client vecchi).
    /// </summary>
    public Guid? IdempotencyKey { get; set; }

    /// <summary>
    /// Hash SHA-256 della richiesta di creazione (32 byte), insieme a <see cref="IdempotencyKey"/>: dice se una
    /// richiesta ripetuta con la stessa chiave ha anche gli stessi dati.
    /// </summary>
    public byte[]? IdempotencyHash { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }

    /// <summary>Cancellazione logica: il movimento resta ed è ripristinabile.</summary>
    public DateTimeOffset? DeletedAt { get; set; }

    public List<EntryShare> Shares { get; set; } = [];

    /// <summary>Cancellazione logica (ripristinabile); la versione cresce di 1.</summary>
    public void SoftDelete(DateTimeOffset now)
    {
        DeletedAt = now;
        UpdatedAt = now;
        Version++;
    }

    /// <summary>Ripristino dopo una cancellazione logica; la versione cresce di 1.</summary>
    public void Restore(DateTimeOffset now)
    {
        DeletedAt = null;
        UpdatedAt = now;
        Version++;
    }
}

public class EntryShare
{
    public Guid EntryId { get; set; }
    public Entry? Entry { get; set; }

    public Guid MemberId { get; set; }
    public Member? Member { get; set; }

    /// <summary>Quota nella valuta del gruppo.</summary>
    public long AmountCents { get; set; }

    /// <summary>Quota nella valuta originale: solo per i movimenti in valuta estera.</summary>
    public long? OriginalAmountCents { get; set; }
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
    /// True se l'attore è un membro con il nome protetto e la richiesta aveva una sua chiave valida:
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

    /// <summary>Per l'azione <c>reverted</c>: id dell'evento annullato (stesso gruppo).</summary>
    public long? RevertsEventId { get; set; }

    /// <summary>Uguale per tutti gli eventi nati dalla stessa operazione (es. un import).</summary>
    public Guid? BatchId { get; set; }
}
