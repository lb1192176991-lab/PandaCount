using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Services;

internal sealed record ParsedKey(Guid Id, Guid MemberId, byte[] Hash, string? Label, DateTimeOffset CreatedAt, DateTimeOffset? LastUsedAt);

internal sealed record ParsedEvent(
    long Id,
    DateTimeOffset CreatedAt,
    string Actor,
    Guid? ActorMemberId,
    bool ActorVerified,
    AuditAction Action,
    AuditEntityType EntityType,
    string? EntityId,
    string? Before,
    string? After,
    long? RevertsEventId,
    Guid? BatchId);

/// <summary>
/// Il file già validato. <c>CitedIds</c>: id di membri e movimenti che lo storico cita ma che nel file non ci
/// sono (elementi eliminati).
/// </summary>
internal sealed record ParsedBackup(
    DateTimeOffset? ExportedAt,
    Guid OriginalGroupId,
    BackupGroupDto Group,
    IReadOnlyList<BackupMemberDto> Members,
    IReadOnlyList<ParsedKey> Keys,
    IReadOnlyList<BackupEntryDto> Entries,
    IReadOnlyList<ParsedEvent> Events,
    IReadOnlySet<Guid> CitedIds);

/// <summary>
/// Legge il JSON campo per campo (niente deserializzazione automatica: i messaggi restano chiari e nessun campo
/// passa senza controllo). Gli errori si raccolgono, fino a <see cref="BackupService.MaxErrors"/>, e si restituiscono insieme.
/// </summary>
internal sealed class BackupParser(Func<Guid, Guid> mapId, bool remapSnapshots)
{
    private static readonly DateTimeOffset MinTimestamp = new(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly DateTimeOffset MaxTimestamp = new(2200, 1, 1, 0, 0, 0, TimeSpan.Zero);

    private readonly Dictionary<string, List<string>> _errors = new(StringComparer.Ordinal);
    private int _errorCount;

    public ParsedBackup Parse(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
            throw Invalid("file", "Il file non è un backup di PandaCount: deve contenere un oggetto JSON.");
        if (!root.TryGetProperty("format", out var format) || format.ValueKind != JsonValueKind.String || !format.ValueEquals(BackupFormat.Name))
            throw Invalid("format", $"Il file non è un backup di PandaCount (manca \"format\": \"{BackupFormat.Name}\").");
        if (!root.TryGetProperty("formatVersion", out var version) || version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out var formatVersion))
            throw Invalid("formatVersion", "Il backup non indica la versione del formato (formatVersion).");
        if (formatVersion != BackupFormat.Version)
            throw Invalid("formatVersion",
                $"Versione del formato non supportata: {formatVersion}. Questa versione di PandaCount legge solo la versione {BackupFormat.Version}.");

        var exportedAt = Present(root, "exportedAt", out _) ? Time(root, "exportedAt", "exportedAt", "Il backup", required: false) : null;

        if (!root.TryGetProperty("group", out var groupEl) || groupEl.ValueKind != JsonValueKind.Object)
            throw Invalid("group", "Nel backup manca il gruppo (group).");
        var membersEl = RequireArray(root, "members", "membri", BackupService.MaxMembers);
        var keysEl = RequireArray(root, "memberKeys", "chiavi dei nomi protetti", BackupService.MaxMemberKeys);
        var entriesEl = RequireArray(root, "entries", "movimenti", BackupService.MaxEntries);
        var eventsEl = RequireArray(root, "auditEvents", "eventi dello storico", BackupService.MaxAuditEvents);

        var (group, originalGroupId) = ParseGroup(groupEl);
        ThrowIfAny();

        var members = ParseMembers(membersEl);
        ThrowIfAny();
        var memberIds = members.Select(m => m.Id).ToHashSet();

        var keys = ParseKeys(keysEl, memberIds);
        var entries = ParseEntries(entriesEl, memberIds, group!.Currency);
        ThrowIfAny();
        var entryIds = entries.Select(e => e.Id).ToHashSet();

        var cited = new HashSet<Guid>();
        var events = ParseEvents(eventsEl, group.Id, memberIds, entryIds, cited);
        ThrowIfAny();

        return new ParsedBackup(exportedAt, originalGroupId, group, members, keys, entries, events, cited);
    }

    // --- Gruppo ---------------------------------------------------------------------------------

    private (BackupGroupDto? Group, Guid OriginalId) ParseGroup(JsonElement el)
    {
        const string path = "group";
        const string what = "Il gruppo";
        var originalId = el.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String && idEl.TryGetGuid(out var raw) ? raw : Guid.Empty;
        var id = Id(el, "id", path, what);
        var name = Text(el, "name", path, what, AdminService.MaxGroupNameLength, required: true);
        var currency = Text(el, "currency", path, what, 3, required: true);
        if (currency is not null && !IsCurrency(currency))
        {
            Fail(path, $"{what}: la valuta deve essere un codice ISO 4217 di tre lettere maiuscole (es. EUR).");
            currency = null;
        }
        var createdAt = Time(el, "createdAt", path, what, required: true);
        var archivedAt = Time(el, "archivedAt", path, what, required: false);
        return id is null || name is null || currency is null || createdAt is null
            ? (null, originalId)
            : (new BackupGroupDto(id.Value, name, currency, createdAt.Value, archivedAt), originalId);
    }

    // --- Membri ---------------------------------------------------------------------------------

    private List<BackupMemberDto> ParseMembers(JsonElement array)
    {
        var result = new List<BackupMemberDto>(array.GetArrayLength());
        var ids = new HashSet<Guid>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        var index = 0;
        foreach (var el in array.EnumerateArray())
        {
            var path = $"members[{index}]";
            var what = $"Membro {++index}";
            if (!IsObject(el, path, what)) continue;
            var before = _errorCount;
            var id = Id(el, "id", path, what);
            var name = Text(el, "name", path, what, MemberService.MaxNameLength, required: true);
            var createdAt = Time(el, "createdAt", path, what, required: true);
            var archivedAt = Time(el, "archivedAt", path, what, required: false);
            var payment = Payment(el, path, what);
            if (id is { } i && !ids.Add(i)) Fail(path, $"{what}: l'id {Original(el, "id")} compare più volte tra i membri.");
            if (name is not null && !names.Add(name)) Fail(path, $"{what}: il nome «{Clip(name)}» compare più volte (i nomi sono univoci nel gruppo).");
            if (_errorCount == before)
                result.Add(new BackupMemberDto(id!.Value, name!, createdAt!.Value, archivedAt, payment));
        }
        return result;
    }

    /// <summary>
    /// Dati di pagamento di un membro, con le regole dell'API. Facoltativi: i backup fatti prima dei dati di
    /// pagamento non hanno «payment».
    /// </summary>
    private MemberPaymentDto? Payment(JsonElement member, string path, string what)
    {
        if (!Present(member, "payment", out var el)) return null;
        if (el.ValueKind != JsonValueKind.Object)
        {
            Fail(path, $"{what}: «payment» non è un oggetto JSON.");
            return null;
        }
        var iban = PaymentField(el, "iban", path, what, PaymentDetails.ValidateIban);
        var paypalMe = PaymentField(el, "paypalMe", path, what, PaymentDetails.ValidatePaypalMe);
        var note = PaymentField(el, "note", path, what, PaymentDetails.ValidateNote);
        var payment = new MemberPaymentDto(iban, paypalMe, note);
        return PaymentDetails.IsEmpty(payment) ? null : payment;
    }

    private string? PaymentField(JsonElement payment, string name, string path, string what, Func<string?, PaymentFieldResult> validate)
    {
        if (!Present(payment, name, out var v)) return null;
        var text = v.ValueKind == JsonValueKind.String ? SafeString(v) : null;
        if (text is null)
        {
            Fail(path, $"{what}: «payment.{name}» deve essere un testo.");
            return null;
        }
        var result = validate(text);
        if (result.Error is { } error) Fail(path, $"{what}: «payment.{name}»: {error}");
        return result.Value;
    }

    // --- Chiavi dei nomi protetti ---------------------------------------------------------------

    private List<ParsedKey> ParseKeys(JsonElement array, HashSet<Guid> memberIds)
    {
        var result = new List<ParsedKey>(array.GetArrayLength());
        var ids = new HashSet<Guid>();
        var hashes = new HashSet<string>(StringComparer.Ordinal);
        var index = 0;
        foreach (var el in array.EnumerateArray())
        {
            var path = $"memberKeys[{index}]";
            var what = $"Chiave {++index}";
            if (!IsObject(el, path, what)) continue;
            var before = _errorCount;
            var id = Id(el, "id", path, what);
            var memberId = Id(el, "memberId", path, what);
            if (memberId is { } m && !memberIds.Contains(m))
                Fail(path, $"{what}: il membro {Original(el, "memberId")} non è tra i membri del backup.");
            var label = Text(el, "label", path, what, MemberKeyService.MaxLabelLength, required: false);
            var createdAt = Time(el, "createdAt", path, what, required: true);
            var lastUsedAt = Time(el, "lastUsedAt", path, what, required: false);

            // Solo l'hash SHA-256 (32 byte) in base64: la chiave in chiaro non esiste sul server.
            byte[]? hash = null;
            var hashBuffer = new byte[33];
            if (!el.TryGetProperty("keyHash", out var hashEl) || hashEl.ValueKind != JsonValueKind.String
                || hashEl.GetRawText().Length > 64
                || !Convert.TryFromBase64String(SafeString(hashEl) ?? "", hashBuffer, out var written) || written != 32)
                Fail(path, $"{what}: «keyHash» deve essere un hash SHA-256 in base64 (32 byte).");
            else
                hash = hashBuffer[..32];

            if (id is { } i && !ids.Add(i)) Fail(path, $"{what}: l'id {Original(el, "id")} compare più volte tra le chiavi.");
            if (memberId is { } owner && hash is not null && !hashes.Add(owner + ":" + Convert.ToBase64String(hash)))
                Fail(path, $"{what}: la stessa chiave compare più volte per lo stesso membro.");
            if (_errorCount == before)
                result.Add(new ParsedKey(id!.Value, memberId!.Value, hash!, label, createdAt!.Value, lastUsedAt));
        }
        return result;
    }

    // --- Movimenti ------------------------------------------------------------------------------

    private List<BackupEntryDto> ParseEntries(JsonElement array, HashSet<Guid> memberIds, string groupCurrency)
    {
        var result = new List<BackupEntryDto>(array.GetArrayLength());
        var ids = new HashSet<Guid>();
        var index = 0;
        foreach (var el in array.EnumerateArray())
        {
            var path = $"entries[{index}]";
            var what = $"Movimento {++index}";
            if (!IsObject(el, path, what)) continue;
            var before = _errorCount;

            var id = Id(el, "id", path, what);
            if (id is { } i && !ids.Add(i)) Fail(path, $"{what}: l'id {Original(el, "id")} compare più volte tra i movimenti.");

            DateOnly date = default;
            if (!el.TryGetProperty("date", out var dateEl) || dateEl.ValueKind != JsonValueKind.String
                || !DateOnly.TryParseExact(SafeString(dateEl), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date)
                || date == default)
                Fail(path, $"{what}: data mancante o non valida (formato atteso AAAA-MM-GG).");

            var type = Enum<EntryType>(el, "type", path, what, "expense, transfer, income");
            var description = Text(el, "description", path, what, ImportService.MaxDescriptionLength, required: true);
            var category = Text(el, "category", path, what, ImportService.MaxCategoryLength, required: false);
            var paidById = Id(el, "paidById", path, what);
            if (paidById is { } p && !memberIds.Contains(p))
                Fail(path, $"{what}: il pagante {Original(el, "paidById")} non è tra i membri del backup.");
            var total = Integer(el, "totalCents", path, what, 0, Limits.MaxAmountCents, required: true);
            var version = Integer(el, "version", path, what, 1, int.MaxValue, required: true);
            var createdAt = Time(el, "createdAt", path, what, required: true);
            var updatedAt = Time(el, "updatedAt", path, what, required: true);
            var deletedAt = Time(el, "deletedAt", path, what, required: false);

            // Valuta originale, totale originale e cambio: tutti o nessuno, come nel check del database.
            string[] originalFields = ["originalCurrency", "originalTotalCents", "exchangeRate"];
            var present = originalFields.Count(f => Present(el, f, out _));
            var foreign = present == originalFields.Length;
            string? currency = null;
            long? originalTotal = null;
            decimal? rate = null;
            if (present != 0 && !foreign)
                Fail(path, $"{what}: valuta originale incompleta (servono insieme originalCurrency, originalTotalCents ed exchangeRate).");
            else if (foreign)
            {
                currency = Text(el, "originalCurrency", path, what, 3, required: true);
                if (currency is not null && !IsCurrency(currency))
                    Fail(path, $"{what}: la valuta originale deve essere un codice ISO 4217 di tre lettere maiuscole.");
                else if (currency == groupCurrency)
                    Fail(path, $"{what}: la valuta originale ({groupCurrency}) è la valuta del gruppo.");
                originalTotal = Integer(el, "originalTotalCents", path, what, 0, Limits.MaxAmountCents, required: true);
                var rateEl = el.GetProperty("exchangeRate");
                if (rateEl.ValueKind != JsonValueKind.Number || !rateEl.TryGetDecimal(out var r)
                    || r <= 0 || r > Limits.MaxExchangeRate || decimal.Round(r, Limits.ExchangeRateDecimals) != r)
                    Fail(path, $"{what}: cambio non valido (maggiore di zero, al massimo {Limits.MaxExchangeRate} e {Limits.ExchangeRateDecimals} decimali).");
                else
                    rate = Money.NormalizeRate(r);
            }

            var shares = ParseShares(el, path, what, memberIds, foreign);

            if (_errorCount == before)
            {
                var sum = 0L;
                var originalSum = 0L;
                foreach (var s in shares)
                {
                    sum = checked(sum + s.AmountCents);
                    originalSum = checked(originalSum + (s.OriginalAmountCents ?? 0));
                }
                if (sum != total)
                    Fail(path, $"{what}: la somma delle quote ({Money.FormatPlain(sum)}) è diversa dal totale ({Money.FormatPlain(total!.Value)}).");
                if (foreign && originalSum != originalTotal)
                    Fail(path, $"{what}: la somma delle quote originali ({Money.FormatPlain(originalSum)}) è diversa dal totale originale ({Money.FormatPlain(originalTotal!.Value)}).");
                if (foreign && SplitCalculator.ConvertTotal(originalTotal!.Value, rate!.Value) != total)
                    Fail(path, $"{what}: il totale non è il totale originale convertito al cambio indicato.");
            }

            if (_errorCount == before)
                result.Add(new BackupEntryDto(id!.Value, date, type!.Value, description!, category, paidById!.Value, total!.Value,
                    currency, originalTotal, rate, (int)version!.Value, createdAt!.Value, updatedAt!.Value, deletedAt, shares));
        }
        return result;
    }

    private List<BackupShareDto> ParseShares(JsonElement entry, string path, string what, HashSet<Guid> memberIds, bool foreign)
    {
        var result = new List<BackupShareDto>();
        if (!entry.TryGetProperty("shares", out var array) || array.ValueKind != JsonValueKind.Array)
        {
            Fail(path, $"{what}: quote mancanti (serve un elenco, anche vuoto).");
            return result;
        }
        if (array.GetArrayLength() > Limits.MaxSharesPerEntry)
        {
            Fail(path, $"{what}: troppe quote (al massimo {Limits.MaxSharesPerEntry} per movimento).");
            return result;
        }
        var seen = new HashSet<Guid>();
        foreach (var el in array.EnumerateArray())
        {
            if (!IsObject(el, path, what + ", quota")) continue;
            var memberId = Id(el, "memberId", path, what + ", quota");
            if (memberId is not { } m) continue;
            if (!memberIds.Contains(m))
                Fail(path, $"{what}: la quota del membro {Original(el, "memberId")} cita un membro che non è nel backup.");
            else if (!seen.Add(m))
                Fail(path, $"{what}: lo stesso membro compare più volte nelle quote.");
            var amount = Integer(el, "amountCents", path, what + ", quota", 0, Limits.MaxAmountCents, required: true);
            long? original = null;
            if (foreign)
                original = Integer(el, "originalAmountCents", path, what + ", quota", 0, Limits.MaxAmountCents, required: true);
            else if (Present(el, "originalAmountCents", out _))
                Fail(path, $"{what}: una quota ha un importo originale ma il movimento non è in valuta estera.");
            if (amount is { } a) result.Add(new BackupShareDto(m, a, original));
        }
        return result;
    }

    // --- Storico --------------------------------------------------------------------------------

    private List<ParsedEvent> ParseEvents(JsonElement array, Guid groupId, HashSet<Guid> memberIds, HashSet<Guid> entryIds, HashSet<Guid> cited)
    {
        var result = new List<ParsedEvent>(array.GetArrayLength());
        var ids = new HashSet<long>();
        var index = 0;
        foreach (var el in array.EnumerateArray())
        {
            var path = $"auditEvents[{index}]";
            var what = $"Evento {++index}";
            if (!IsObject(el, path, what)) continue;
            var before = _errorCount;

            var id = Integer(el, "id", path, what, 1, long.MaxValue, required: true);
            if (id is { } i && !ids.Add(i)) Fail(path, $"{what}: l'id {i} compare più volte nello storico.");
            var createdAt = Time(el, "createdAt", path, what, required: true);
            var actor = Text(el, "actor", path, what, 100, required: true);
            var actorMemberId = Present(el, "actorMemberId", out _) ? Id(el, "actorMemberId", path, what, track: memberIds, cited: cited) : null;
            var verified = false;
            if (Present(el, "actorVerified", out var verifiedEl))
            {
                if (verifiedEl.ValueKind is JsonValueKind.True or JsonValueKind.False) verified = verifiedEl.GetBoolean();
                else Fail(path, $"{what}: «actorVerified» deve essere true o false.");
            }
            var action = Enum<AuditAction>(el, "action", path, what, "created, updated, deleted, …");
            var entityType = Enum<AuditEntityType>(el, "entityType", path, what, "entry, member, import, group");

            var entityId = Text(el, "entityId", path, what, 100, required: false);
            if (entityType is { } et && _errorCount == before)
                entityId = MapEntityId(et, entityId, path, what, groupId, memberIds, entryIds, cited);

            var snapshotBefore = Snapshot(el, "before", path, what);
            var snapshotAfter = Snapshot(el, "after", path, what);
            var reverts = Integer(el, "revertsEventId", path, what, 1, long.MaxValue, required: false);
            var batchId = Present(el, "batchId", out _) ? Id(el, "batchId", path, what) : null;

            if (_errorCount == before)
                result.Add(new ParsedEvent(id!.Value, createdAt!.Value, actor!, actorMemberId, verified, action!.Value, entityType!.Value,
                    entityId, snapshotBefore, snapshotAfter, reverts, batchId));
        }

        // Un evento può annullare solo un evento precedente dello stesso file.
        result.Sort((a, b) => a.Id.CompareTo(b.Id));
        foreach (var e in result.Where(e => e.RevertsEventId is { } r && (r >= e.Id || !ids.Contains(r))))
            Fail("auditEvents", $"Evento con id {e.Id}: «revertsEventId» ({e.RevertsEventId}) non indica un evento precedente del backup.");
        return result;
    }

    /// <summary>
    /// L'<c>entityId</c> di un evento deve riguardare questo gruppo: l'id del gruppo stesso, oppure un membro o
    /// un movimento. Quelli che nel file non ci sono (eliminati) finiscono in <paramref name="cited"/>.
    /// </summary>
    private string? MapEntityId(AuditEntityType type, string? entityId, string path, string what, Guid groupId,
        HashSet<Guid> memberIds, HashSet<Guid> entryIds, HashSet<Guid> cited)
    {
        var isGuid = Guid.TryParseExact(entityId, "D", out var parsed) && parsed != Guid.Empty;
        var mapped = isGuid ? mapId(parsed) : Guid.Empty;
        switch (type)
        {
            case AuditEntityType.Group:
                if (!isGuid || mapped != groupId)
                    Fail(path, $"{what}: un evento del gruppo deve avere come «entityId» l'id del gruppo del backup.");
                break;
            case AuditEntityType.Entry or AuditEntityType.Member:
                if (!isGuid)
                    Fail(path, $"{what}: «entityId» deve essere l'id di un {(type == AuditEntityType.Entry ? "movimento" : "membro")}.");
                else if (!(type == AuditEntityType.Entry ? entryIds : memberIds).Contains(mapped))
                    cited.Add(mapped);
                break;
        }
        return isGuid ? mapped.ToString() : entityId;
    }

    /// <summary>
    /// Snapshot <c>before</c>/<c>after</c>: un oggetto JSON (o niente). Viene riscritto da capo, così in database
    /// arriva solo JSON che Postgres accetta (niente NUL, niente surrogati spezzati, numeri decimali normali);
    /// con id nuovi, gli id al suo interno vengono rimappati.
    /// </summary>
    private string? Snapshot(JsonElement ev, string name, string path, string what)
    {
        if (!Present(ev, name, out var el)) return null;
        if (el.ValueKind != JsonValueKind.Object)
        {
            Fail(path, $"{what}: «{name}» deve essere un oggetto JSON.");
            return null;
        }
        try
        {
            var buffer = new ArrayBufferWriter<byte>();
            using (var writer = new Utf8JsonWriter(buffer))
                WriteSnapshot(writer, el, null);
            return Encoding.UTF8.GetString(buffer.WrittenSpan);
        }
        catch (Exception ex) when (ex is FormatException or InvalidOperationException)
        {
            Fail(path, $"{what}: «{name}» contiene testo o numeri non validi.");
            return null;
        }
    }

    private void WriteSnapshot(Utf8JsonWriter writer, JsonElement el, string? propertyName)
    {
        switch (el.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                foreach (var p in el.EnumerateObject())
                {
                    writer.WritePropertyName(CleanJsonText(p.Name));
                    WriteSnapshot(writer, p.Value, p.Name);
                }
                writer.WriteEndObject();
                break;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in el.EnumerateArray()) WriteSnapshot(writer, item, propertyName);
                writer.WriteEndArray();
                break;
            case JsonValueKind.String:
                var text = CleanJsonText(el.GetString()!);
                // Solo nei campi che per nome sono id (id, paidById, memberId…): una descrizione non si tocca.
                if (remapSnapshots && propertyName is not null && (propertyName == "id" || propertyName.EndsWith("Id", StringComparison.Ordinal))
                    && Guid.TryParseExact(text, "D", out var guid) && guid != Guid.Empty)
                    writer.WriteStringValue(mapId(guid));
                else
                    writer.WriteStringValue(text);
                break;
            case JsonValueKind.Number:
                if (!el.TryGetDecimal(out _)) throw new FormatException("Numero fuori scala.");
                writer.WriteRawValue(el.GetRawText(), skipInputValidation: true);
                break;
            case JsonValueKind.True:
                writer.WriteBooleanValue(true);
                break;
            case JsonValueKind.False:
                writer.WriteBooleanValue(false);
                break;
            default:
                writer.WriteNullValue();
                break;
        }
    }

    /// <summary>jsonb non accetta U+0000; i surrogati spezzati li rifiuta già <c>GetString</c>.</summary>
    private static string CleanJsonText(string text) =>
        text.Contains('\0') ? throw new FormatException("Carattere NUL.") : text;

    // --- Lettura dei singoli campi --------------------------------------------------------------

    private static bool Present(JsonElement o, string name, out JsonElement value) =>
        o.TryGetProperty(name, out value) && value.ValueKind != JsonValueKind.Null;

    private bool IsObject(JsonElement el, string path, string what)
    {
        if (el.ValueKind == JsonValueKind.Object) return true;
        Fail(path, $"{what}: non è un oggetto JSON.");
        return false;
    }

    private JsonElement RequireArray(JsonElement root, string name, string label, int max)
    {
        if (!root.TryGetProperty(name, out var array) || array.ValueKind != JsonValueKind.Array)
            throw Invalid(name, $"Nel backup manca l'elenco «{name}» ({label}).");
        var count = array.GetArrayLength();
        if (count > max)
            throw Invalid(name, $"Il backup contiene troppi elementi in «{name}» ({label}): {count} (massimo {max}).");
        return array;
    }

    /// <summary>Testo a riga singola, con le regole dell'API: spazi esterni tolti, niente caratteri di controllo.</summary>
    private string? Text(JsonElement o, string name, string path, string what, int maxLength, bool required)
    {
        if (!Present(o, name, out var v))
        {
            if (required) Fail(path, $"{what}: manca «{name}».");
            return null;
        }
        if (v.ValueKind != JsonValueKind.String)
        {
            Fail(path, $"{what}: «{name}» deve essere un testo.");
            return null;
        }
        var text = SafeString(v)?.Trim();
        if (text is null || !Limits.IsCleanText(text))
        {
            Fail(path, $"{what}: «{name}» contiene caratteri non ammessi.");
            return null;
        }
        if (text.Length == 0)
        {
            if (required) Fail(path, $"{what}: «{name}» è vuoto.");
            return null;
        }
        if (text.Length > maxLength)
        {
            Fail(path, $"{what}: «{name}» supera i {maxLength} caratteri.");
            return null;
        }
        return text;
    }

    /// <summary>System.Text.Json non converte in stringa un surrogato UTF-16 isolato: in quel caso null.</summary>
    private static string? SafeString(JsonElement v)
    {
        try
        {
            return v.GetString();
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    /// <summary>
    /// Id obbligatorio (UUID non vuoto), già passato dalla mappa degli id. Con <paramref name="track"/>: se l'id
    /// non è tra quelli noti finisce in <paramref name="cited"/>.
    /// </summary>
    private Guid? Id(JsonElement o, string name, string path, string what, HashSet<Guid>? track = null, HashSet<Guid>? cited = null)
    {
        if (!Present(o, name, out var v) || v.ValueKind != JsonValueKind.String || !v.TryGetGuid(out var id) || id == Guid.Empty)
        {
            Fail(path, $"{what}: «{name}» mancante o non valido (serve un UUID).");
            return null;
        }
        var mapped = mapId(id);
        if (track is not null && !track.Contains(mapped)) cited?.Add(mapped);
        return mapped;
    }

    /// <summary>L'id com'è scritto nel file, per i messaggi (con id nuovi quello rimappato non direbbe nulla).</summary>
    private static string Original(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? Clip(SafeString(v)) ?? "" : "";

    private long? Integer(JsonElement o, string name, string path, string what, long min, long max, bool required)
    {
        if (!Present(o, name, out var v))
        {
            if (required) Fail(path, $"{what}: manca «{name}».");
            return null;
        }
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out var n) || n < min || n > max)
        {
            Fail(path, $"{what}: «{name}» deve essere un numero intero tra {min} e {max}.");
            return null;
        }
        return n;
    }

    private DateTimeOffset? Time(JsonElement o, string name, string path, string what, bool required)
    {
        if (!Present(o, name, out var v))
        {
            if (required) Fail(path, $"{what}: manca «{name}».");
            return null;
        }
        if (v.ValueKind != JsonValueKind.String || !v.TryGetDateTimeOffset(out var t) || t < MinTimestamp || t > MaxTimestamp)
        {
            Fail(path, $"{what}: «{name}» non è una data e ora valida (ISO 8601).");
            return null;
        }
        return t.ToUniversalTime();
    }

    private T? Enum<T>(JsonElement o, string name, string path, string what, string allowed) where T : struct, Enum
    {
        if (Present(o, name, out var v) && v.ValueKind == JsonValueKind.String && EnumStrings.TryParseWire<T>(SafeString(v), out var value))
            return value;
        Fail(path, $"{what}: «{name}» mancante o sconosciuto (ammessi: {allowed}).");
        return null;
    }

    private static bool IsCurrency(string text) => text.Length == 3 && text.All(char.IsAsciiLetterUpper);

    private static string? Clip(string? s) => s is { Length: > 60 } ? s[..60] + "…" : s;

    // --- Errori ---------------------------------------------------------------------------------

    private static ApiProblemException Invalid(string field, string message) => ApiProblemException.Validation(field, message);

    private void Fail(string path, string message)
    {
        if (!_errors.TryGetValue(path, out var list)) _errors[path] = list = [];
        list.Add(message);
        if (++_errorCount < BackupService.MaxErrors) return;
        _errors["file"] = [$"Troppi errori: la validazione si è fermata dopo i primi {BackupService.MaxErrors}."];
        ThrowIfAny();
    }

    private void ThrowIfAny()
    {
        if (_errorCount > 0)
            throw ApiProblemException.Validation(_errors.ToDictionary(kv => kv.Key, kv => kv.Value.ToArray()));
    }
}
