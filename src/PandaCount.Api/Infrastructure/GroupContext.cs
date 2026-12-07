namespace PandaCount.Api.Infrastructure;

/// <summary>
/// Gruppo della richiesta corrente, ricavato dall'hash del token Bearer.
/// Vuoto (Guid.Empty) per le richieste senza gruppo: il filtro globale del DbContext non restituisce nulla.
/// </summary>
public sealed class GroupContext
{
    public Guid GroupId { get; private set; }
    public string GroupName { get; private set; } = "";
    public bool IsArchived { get; private set; }
    public bool HasGroup => GroupId != Guid.Empty;

    public void Set(Guid groupId, string name, bool isArchived)
    {
        GroupId = groupId;
        GroupName = name;
        IsArchived = isArchived;
    }
}
