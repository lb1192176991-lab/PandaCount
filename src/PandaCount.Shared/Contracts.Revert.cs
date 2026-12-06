namespace PandaCount.Shared;

// Contratti dell'annullamento delle modifiche (POST /api/audit/{eventId}/revert e amministrazione).

/// <summary>
/// «Riporta il gruppo a una data»: movimenti e membri tornano allo stato che avevano in <c>Timestamp</c>.
/// Con <c>DryRun</c> non si salva nulla e la risposta è l'anteprima.
/// </summary>
public sealed record RevertToRequest(DateTimeOffset Timestamp, bool DryRun = false);

/// <summary>Elemento che l'annullamento non ha toccato, con il motivo (testo per l'utente).</summary>
public sealed record RevertSkippedDto(AuditEntityType EntityType, string EntityId, string Label, string Reason);

/// <summary>
/// Esito di un annullamento.
/// <list type="bullet">
/// <item><c>EntriesRestored</c>: movimenti riportati a una versione precedente (compresi quelli tornati tra i non eliminati).</item>
/// <item><c>EntriesDeleted</c>: movimenti eliminati (eliminazione logica, ripristinabili).</item>
/// <item><c>MembersRestored</c>: membri ricreati o riportati a nome/archiviazione di prima.</item>
/// <item><c>MembersDeleted</c> e <c>MembersArchived</c>: membri eliminati, o archiviati perché hanno ancora movimenti.</item>
/// <item><c>GroupRestored</c>: nome, valuta o archiviazione del gruppo riportati a prima (solo amministrazione).</item>
/// <item><c>Skipped</c>: quello che non si è potuto o voluto toccare, con il motivo.</item>
/// <item><c>EventIds</c>: eventi <c>reverted</c> scritti nello storico (vuoto con <c>DryRun</c>).</item>
/// </list>
/// </summary>
public sealed record RevertResultDto(
    bool DryRun,
    int EntriesRestored,
    int EntriesDeleted,
    int MembersRestored,
    int MembersDeleted,
    int MembersArchived,
    bool GroupRestored,
    IReadOnlyList<RevertSkippedDto> Skipped,
    IReadOnlyList<long> EventIds);
