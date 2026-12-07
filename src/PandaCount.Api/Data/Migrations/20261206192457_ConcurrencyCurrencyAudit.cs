using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace PandaCount.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class ConcurrencyCurrencyAudit : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<long>(
                name: "original_amount_cents",
                table: "entry_shares",
                type: "bigint",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "exchange_rate",
                table: "entries",
                type: "numeric(18,8)",
                precision: 18,
                scale: 8,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "original_currency",
                table: "entries",
                type: "character(3)",
                fixedLength: true,
                maxLength: 3,
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "original_total_cents",
                table: "entries",
                type: "bigint",
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "version",
                table: "entries",
                type: "integer",
                nullable: false,
                defaultValue: 1);

            migrationBuilder.AddColumn<Guid>(
                name: "batch_id",
                table: "audit_events",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "reverts_event_id",
                table: "audit_events",
                type: "bigint",
                nullable: true);

            migrationBuilder.AddCheckConstraint(
                name: "ck_entry_shares_original_amount_cents",
                table: "entry_shares",
                sql: "original_amount_cents IS NULL OR original_amount_cents >= 0");

            migrationBuilder.AddCheckConstraint(
                name: "ck_entries_original_currency",
                table: "entries",
                sql: "(original_currency IS NULL AND original_total_cents IS NULL AND exchange_rate IS NULL) OR (original_currency IS NOT NULL AND original_total_cents IS NOT NULL AND exchange_rate IS NOT NULL AND original_currency COLLATE \"C\" ~ '^[A-Z]{3}$' AND original_total_cents >= 0 AND exchange_rate > 0)");

            migrationBuilder.AddCheckConstraint(
                name: "ck_entries_version",
                table: "entries",
                sql: "version >= 1");

            migrationBuilder.CreateIndex(
                name: "ix_audit_events_batch_id",
                table: "audit_events",
                column: "batch_id",
                filter: "batch_id IS NOT NULL");

            migrationBuilder.CreateIndex(
                name: "ix_audit_events_reverts_event_id",
                table: "audit_events",
                column: "reverts_event_id",
                filter: "reverts_event_id IS NOT NULL");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_entry_shares_original_amount_cents",
                table: "entry_shares");

            migrationBuilder.DropCheckConstraint(
                name: "ck_entries_original_currency",
                table: "entries");

            migrationBuilder.DropCheckConstraint(
                name: "ck_entries_version",
                table: "entries");

            migrationBuilder.DropIndex(
                name: "ix_audit_events_batch_id",
                table: "audit_events");

            migrationBuilder.DropIndex(
                name: "ix_audit_events_reverts_event_id",
                table: "audit_events");

            migrationBuilder.DropColumn(
                name: "original_amount_cents",
                table: "entry_shares");

            migrationBuilder.DropColumn(
                name: "exchange_rate",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "original_currency",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "original_total_cents",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "version",
                table: "entries");

            migrationBuilder.DropColumn(
                name: "batch_id",
                table: "audit_events");

            migrationBuilder.DropColumn(
                name: "reverts_event_id",
                table: "audit_events");
        }
    }
}
