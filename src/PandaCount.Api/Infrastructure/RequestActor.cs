namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Chi sta scrivendo, per lo storico modifiche. Non è un'identità verificata, tranne quando
/// <see cref="Verified"/> è true (nome protetto e chiave valida nella richiesta).
/// </summary>
public sealed class RequestActor
{
    public const string Anonymous = "anonimo";
    public const string Admin = "admin";

    public string Name { get; set; } = Anonymous;
    public Guid? MemberId { get; set; }

    /// <summary>True se il nome del membro è protetto e la richiesta ha presentato una sua chiave valida.</summary>
    public bool Verified { get; set; }

    /// <summary>Id della chiave presentata (per indicare "questo dispositivo" nell'elenco delle chiavi).</summary>
    public Guid? KeyId { get; set; }
}
