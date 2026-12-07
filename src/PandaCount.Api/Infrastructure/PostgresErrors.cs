using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace PandaCount.Api.Infrastructure;

/// <summary>Riconoscimento degli errori di Postgres dentro le eccezioni di EF Core e Npgsql.</summary>
public static class PostgresErrors
{
    /// <summary>La prima <see cref="PostgresException"/> nella catena delle InnerException (l'eccezione stessa compresa).</summary>
    public static PostgresException? Find(Exception? ex)
    {
        for (; ex is not null; ex = ex.InnerException)
            if (ex is PostgresException pg) return pg;
        return null;
    }

    /// <summary>Violazione di un vincolo unique, sollevata direttamente da Npgsql o da SaveChanges.</summary>
    public static bool IsUniqueViolation(Exception exception) =>
        exception is DbUpdateException { InnerException: PostgresException { SqlState: PostgresErrorCodes.UniqueViolation } }
        || exception is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation };
}
