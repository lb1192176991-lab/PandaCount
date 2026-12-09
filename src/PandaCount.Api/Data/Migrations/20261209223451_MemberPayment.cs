using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace PandaCount.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class MemberPayment : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "iban",
                table: "members",
                type: "character varying(34)",
                maxLength: 34,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "payment_note",
                table: "members",
                type: "character varying(200)",
                maxLength: 200,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "paypal_me",
                table: "members",
                type: "character varying(20)",
                maxLength: 20,
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "iban",
                table: "members");

            migrationBuilder.DropColumn(
                name: "payment_note",
                table: "members");

            migrationBuilder.DropColumn(
                name: "paypal_me",
                table: "members");
        }
    }
}
