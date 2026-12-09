using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Data;

/// <summary>
/// DbContext di PandaCount. Membri, chiavi dei membri, movimenti, quote e storico hanno un filtro globale sul gruppo
/// della richiesta (ricavato dal token): senza gruppo non si vede nulla. Solo l'amministrazione
/// usa IgnoreQueryFilters, in modo esplicito.
/// </summary>
public class PandaCountDbContext(DbContextOptions<PandaCountDbContext> options, GroupContext? groupContext = null)
    : DbContext(options)
{
    public const string MigrationsHistoryTable = "ef_migrations";

    /// <summary>Gruppo della richiesta corrente; Guid.Empty se non c'è (nessuna riga visibile).</summary>
    private Guid CurrentGroupId => groupContext?.GroupId ?? Guid.Empty;

    public DbSet<Group> Groups => Set<Group>();
    public DbSet<Member> Members => Set<Member>();
    public DbSet<MemberKey> MemberKeys => Set<MemberKey>();
    public DbSet<Entry> Entries => Set<Entry>();
    public DbSet<EntryShare> EntryShares => Set<EntryShare>();
    public DbSet<AuditEvent> AuditEvents => Set<AuditEvent>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<Group>(e =>
        {
            e.ToTable("groups");
            e.Property(x => x.Name).HasMaxLength(100).IsRequired();
            e.Property(x => x.Currency).HasMaxLength(3).IsRequired();
            e.Property(x => x.AccessTokenHash).HasColumnType("bytea").IsRequired();
            e.HasIndex(x => x.AccessTokenHash).IsUnique();
        });

        b.Entity<Member>(e =>
        {
            e.ToTable("members");
            e.Property(x => x.Name).HasMaxLength(100).IsRequired();
            e.Property(x => x.Iban).HasMaxLength(PaymentDetails.MaxIbanLength);
            e.Property(x => x.PaypalMe).HasMaxLength(PaymentDetails.MaxPaypalMeLength);
            e.Property(x => x.PaymentNote).HasMaxLength(PaymentDetails.MaxNoteLength);
            e.HasIndex(x => new { x.GroupId, x.Name }).IsUnique();
            e.HasOne(x => x.Group).WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<MemberKey>(e =>
        {
            e.ToTable("member_keys", t => t.HasCheckConstraint("ck_member_keys_kind", "kind IN ('device', 'link')"));
            e.Property(x => x.KeyHash).HasColumnType("bytea").IsRequired();
            e.Property(x => x.Kind).HasMaxLength(10).IsRequired().HasConversion(WireConverter<MemberKeyKind>());
            e.Property(x => x.Label).HasMaxLength(60);
            // La stessa chiave non si registra due volte per lo stesso membro.
            e.HasIndex(x => new { x.MemberId, x.KeyHash }).IsUnique();
            e.HasIndex(x => x.GroupId);
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            // Eliminato il membro, spariscono le sue chiavi.
            e.HasOne(x => x.Member).WithMany().HasForeignKey(x => x.MemberId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<Entry>(e =>
        {
            e.ToTable("entries", t =>
            {
                t.HasCheckConstraint("ck_entries_type", "type IN ('expense', 'transfer', 'income')");
                t.HasCheckConstraint("ck_entries_total_cents", "total_cents >= 0");
                t.HasCheckConstraint("ck_entries_version", "version >= 1");
                // Valuta originale, totale originale e cambio: tutti null o tutti valorizzati (e sensati).
                // IS NOT NULL espliciti: un confronto con NULL dà NULL, che per un check non è una violazione.
                // COLLATE "C": senza, in alcune localizzazioni [A-Z] comprende anche le minuscole.
                t.HasCheckConstraint("ck_entries_original_currency",
                    "(original_currency IS NULL AND original_total_cents IS NULL AND exchange_rate IS NULL) OR " +
                    "(original_currency IS NOT NULL AND original_total_cents IS NOT NULL AND exchange_rate IS NOT NULL AND " +
                    "original_currency COLLATE \"C\" ~ '^[A-Z]{3}$' AND original_total_cents >= 0 AND exchange_rate > 0)");
                // Chiave di idempotenza e hash della richiesta: insieme o nessuno dei due.
                t.HasCheckConstraint("ck_entries_idempotency",
                    "(idempotency_key IS NULL AND idempotency_hash IS NULL) OR (idempotency_key IS NOT NULL AND idempotency_hash IS NOT NULL)");
            });
            e.Property(x => x.OriginalCurrency).HasMaxLength(3).IsFixedLength();
            e.Property(x => x.ExchangeRate).HasPrecision(18, 8);
            e.Property(x => x.Version).HasDefaultValue(1).IsConcurrencyToken();
            e.Property(x => x.Type).HasMaxLength(20).IsRequired().HasConversion(WireConverter<EntryType>());
            e.Property(x => x.Description).HasMaxLength(500).IsRequired();
            e.Property(x => x.Category).HasMaxLength(100);
            e.HasIndex(x => new { x.GroupId, x.Date });
            e.Property(x => x.IdempotencyHash).HasColumnType("bytea");
            // Una chiave di idempotenza crea al massimo un movimento per gruppo: anche con due richieste contemporanee.
            e.HasIndex(x => new { x.GroupId, x.IdempotencyKey }).IsUnique().HasFilter("idempotency_key IS NOT NULL");
            e.HasOne(x => x.Group).WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.PaidBy).WithMany().HasForeignKey(x => x.PaidById).OnDelete(DeleteBehavior.Restrict);
            e.HasMany(x => x.Shares).WithOne(x => x.Entry).HasForeignKey(x => x.EntryId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<EntryShare>(e =>
        {
            e.ToTable("entry_shares", t =>
            {
                t.HasCheckConstraint("ck_entry_shares_amount_cents", "amount_cents >= 0");
                t.HasCheckConstraint("ck_entry_shares_original_amount_cents", "original_amount_cents IS NULL OR original_amount_cents >= 0");
            });
            e.HasKey(x => new { x.EntryId, x.MemberId });
            e.HasOne(x => x.Member).WithMany().HasForeignKey(x => x.MemberId).OnDelete(DeleteBehavior.Restrict);
            e.HasQueryFilter(x => x.Entry!.GroupId == CurrentGroupId);
        });

        b.Entity<AuditEvent>(e =>
        {
            e.ToTable("audit_events");
            e.Property(x => x.Id).UseIdentityAlwaysColumn();
            e.Property(x => x.Actor).HasMaxLength(100).IsRequired();
            e.Property(x => x.Action).HasMaxLength(30).IsRequired().HasConversion(WireConverter<AuditAction>());
            e.Property(x => x.EntityType).HasMaxLength(30).IsRequired().HasConversion(WireConverter<AuditEntityType>());
            e.Property(x => x.EntityId).HasMaxLength(100);
            e.Property(x => x.Before).HasColumnType("jsonb");
            e.Property(x => x.After).HasColumnType("jsonb");
            e.HasIndex(x => new { x.GroupId, x.CreatedAt });
            e.HasIndex(x => new { x.EntityType, x.EntityId });
            // Niente chiave esterna su reverts_event_id: lo storico è append-only e si cancella solo con il gruppo.
            e.HasIndex(x => x.RevertsEventId).HasFilter("reverts_event_id IS NOT NULL");
            e.HasIndex(x => x.BatchId).HasFilter("batch_id IS NOT NULL");
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        ApplySnakeCase(b);
    }

    /// <summary>Enum salvati come le stesse stringhe usate nel JSON.</summary>
    private static ValueConverter<T, string> WireConverter<T>() where T : struct, Enum =>
        new(v => v.ToWire(), v => EnumStrings.ParseWire<T>(v));

    /// <summary>Nomi di tabelle, colonne, chiavi e indici in snake_case.</summary>
    private static void ApplySnakeCase(ModelBuilder b)
    {
        foreach (var entity in b.Model.GetEntityTypes())
        {
            foreach (var p in entity.GetProperties())
                p.SetColumnName(ToSnake(p.Name));
            foreach (var k in entity.GetKeys())
                k.SetName(ToSnake(k.GetName() ?? ""));
            foreach (var fk in entity.GetForeignKeys())
                fk.SetConstraintName(ToSnake(fk.GetConstraintName() ?? ""));
            foreach (var ix in entity.GetIndexes())
                ix.SetDatabaseName(ToSnake(ix.GetDatabaseName() ?? ""));
        }
    }

    private static string ToSnake(string name)
    {
        var sb = new StringBuilder(name.Length + 8);
        for (var i = 0; i < name.Length; i++)
        {
            var c = name[i];
            if (char.IsUpper(c))
            {
                if (i > 0 && name[i - 1] != '_' && (char.IsLower(name[i - 1]) || (i + 1 < name.Length && char.IsLower(name[i + 1]))))
                    sb.Append('_');
                sb.Append(char.ToLowerInvariant(c));
            }
            else sb.Append(c);
        }
        return sb.ToString();
    }
}
