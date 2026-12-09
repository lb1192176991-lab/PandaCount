using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace PandaCount.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class EntryIdempotencyKey : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<byte[]>(
                name: "idempotency_hash",
                table: "entries",
                type: "bytea",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "idempotency_key",
                table: "entries",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "ix_entries_group_id_idempotency_key",
                table: "entries",
                columns: new[] { "group_id", "idempotency_key" },
                unique: true,
                filter: "idempotency_key IS NOT NULL");

            migrationBuilder.AddCheckConstraint(
                name: "ck_entries_idempotency",
                table: "entries",
                sql: "(idempotency_key IS NULL AND idempotency_hash IS NULL) OR (idempotency_key IS NOT NULL AND idempotency_hash IS NOT NULL)");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "ix_entries_group_id_idempotency_key",
                table: "entries");

            migrationBuilder.DropCheckConstraint(
                name: "ck_entries_idempotency",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "idempotency_hash",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "idempotency_key",
                table: "entries");
        }
    }
}
