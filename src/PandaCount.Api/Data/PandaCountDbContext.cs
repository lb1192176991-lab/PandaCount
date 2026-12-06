using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;

namespace PandaCount.Api.Data;

/// <summary>
/// DbContext di PandaCount. Membri, movimenti, quote e storico hanno un filtro globale sul gruppo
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
    public DbSet<Entry> Entries => Set<Entry>();
    public DbSet<EntryShare> EntryShares => Set<EntryShare>();
    public DbSet<AuditEvent> AuditEvents => Set<AuditEvent>();
    public DbSet<PasskeyCredential> PasskeyCredentials => Set<PasskeyCredential>();
    public DbSet<PasskeyChallenge> PasskeyChallenges => Set<PasskeyChallenge>();
    public DbSet<PasskeySession> PasskeySessions => Set<PasskeySession>();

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
            e.HasIndex(x => new { x.GroupId, x.Name }).IsUnique();
            e.HasOne(x => x.Group).WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<Entry>(e =>
        {
            e.ToTable("entries", t =>
            {
                t.HasCheckConstraint("ck_entries_type", "type IN ('expense', 'transfer', 'income')");
                t.HasCheckConstraint("ck_entries_total_cents", "total_cents >= 0");
            });
            e.Property(x => x.Type).HasMaxLength(20).IsRequired().HasConversion(WireConverter<EntryType>());
            e.Property(x => x.Description).HasMaxLength(500).IsRequired();
            e.Property(x => x.Category).HasMaxLength(100);
            e.HasIndex(x => new { x.GroupId, x.Date });
            e.HasOne(x => x.Group).WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.PaidBy).WithMany().HasForeignKey(x => x.PaidById).OnDelete(DeleteBehavior.Restrict);
            e.HasMany(x => x.Shares).WithOne(x => x.Entry).HasForeignKey(x => x.EntryId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<EntryShare>(e =>
        {
            e.ToTable("entry_shares", t => t.HasCheckConstraint("ck_entry_shares_amount_cents", "amount_cents >= 0"));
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
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        ConfigurePasskeys(b);

        ApplySnakeCase(b);
    }

    /// <summary>Passkey: credenziali, challenge e sessioni seguono il membro (cascade) e hanno lo stesso filtro sul gruppo.</summary>
    private void ConfigurePasskeys(ModelBuilder b)
    {
        b.Entity<PasskeyCredential>(e =>
        {
            e.ToTable("passkey_credentials");
            e.Property(x => x.CredentialId).HasColumnType("bytea").HasMaxLength(1023).IsRequired();
            e.Property(x => x.PublicKey).HasColumnType("bytea").IsRequired();
            e.Property(x => x.Name).HasMaxLength(60).IsRequired();
            e.Property(x => x.Transports).HasMaxLength(100);
            e.HasIndex(x => x.CredentialId).IsUnique();
            e.HasIndex(x => x.MemberId);
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.Member).WithMany().HasForeignKey(x => x.MemberId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<PasskeyChallenge>(e =>
        {
            e.ToTable("passkey_challenges", t => t.HasCheckConstraint("ck_passkey_challenges_kind", "kind IN ('register', 'login')"));
            e.Property(x => x.Kind).HasMaxLength(20).IsRequired();
            e.Property(x => x.OptionsJson).IsRequired();
            e.HasIndex(x => x.ExpiresAt);
            e.HasIndex(x => x.MemberId);
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.Member).WithMany().HasForeignKey(x => x.MemberId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<PasskeySession>(e =>
        {
            e.ToTable("passkey_sessions");
            e.Property(x => x.TokenHash).HasColumnType("bytea").IsRequired();
            e.HasIndex(x => x.TokenHash).IsUnique();
            e.HasIndex(x => x.MemberId);
            e.HasIndex(x => x.ExpiresAt);
            e.HasOne<Group>().WithMany().HasForeignKey(x => x.GroupId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.Member).WithMany().HasForeignKey(x => x.MemberId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne(x => x.Credential).WithMany().HasForeignKey(x => x.CredentialId).OnDelete(DeleteBehavior.Cascade);
            e.HasQueryFilter(x => x.GroupId == CurrentGroupId);
        });

        b.Entity<AuditEvent>().Property(x => x.ActorVerified).HasDefaultValue(false);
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
