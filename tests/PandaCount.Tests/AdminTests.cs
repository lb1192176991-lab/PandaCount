using System.Net;
using System.Net.Http.Json;
using Npgsql;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;

namespace PandaCount.Tests;

public class AdminTests
{
    [Fact]
    public async Task No_group_exists_at_startup_and_creation_requires_admin()
    {
        await using var app = new TestApp();
        Assert.Empty((await app.Admin().GetFromJsonAsync<List<AdminGroupDto>>("/api/admin/groups"))!);
        var res = await app.Anonymous().PostAsJsonAsync("/api/admin/groups", new CreateGroupRequest("X"));
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task Created_group_has_256_bit_token_stored_only_as_hash()
    {
        await using var app = new TestApp();
        var res = await app.Admin().PostAsJsonAsync("/api/admin/groups", new CreateGroupRequest("Vacanze", "eur"));
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var created = (await res.Content.ReadFromJsonAsync<CreatedGroupDto>())!;
        Assert.Equal("EUR", created.Group.Currency);
        Assert.Equal(43, created.Link.AccessToken.Length); // 32 byte in base64url
        Assert.Equal("/g#" + created.Link.AccessToken, created.Link.LinkPath);

        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand("SELECT access_token_hash FROM groups", conn);
        var hash = (byte[])(await cmd.ExecuteScalarAsync())!;
        Assert.Equal(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(created.Link.AccessToken)), hash);
        await using var all = new NpgsqlCommand("SELECT string_agg(t::text, '') FROM groups t", conn);
        Assert.DoesNotContain(created.Link.AccessToken, (string)(await all.ExecuteScalarAsync())!);

        // Il token non compare mai nell'elenco dell'amministrazione.
        Assert.DoesNotContain(created.Link.AccessToken, await app.Admin().GetStringAsync("/api/admin/groups"));
    }

    [Fact]
    public async Task List_shows_counts_and_last_activity()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Casa");
        var a = await g.AddMemberAsync("Anna");
        await g.AddEntryAsync(Requests.Expense(a.Id, 100, a.Id));
        var list = await app.Admin().GetFromJsonAsync<List<AdminGroupDto>>("/api/admin/groups");
        var item = Assert.Single(list!);
        Assert.Equal(1, item.MemberCount);
        Assert.Equal(1, item.EntryCount);
        Assert.NotNull(item.LastActivityAt);
    }

    [Fact]
    public async Task Rotating_token_revokes_old_link()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var res = await app.Admin().PostAsync($"/api/admin/groups/{g.Id}/rotate-token", null);
        var link = (await res.Content.ReadFromJsonAsync<GroupLinkDto>())!;
        Assert.NotEqual(g.Token, link.AccessToken);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync("/api/me")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await app.ForToken(link.AccessToken).GetAsync("/api/me")).StatusCode);

        var audit = await app.ForToken(link.AccessToken).GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit?action=tokenRotated");
        var ev = Assert.Single(audit!.Items);
        Assert.Equal("admin", ev.Actor);
        Assert.Null(ev.After);
        Assert.Equal(HttpStatusCode.NotFound, (await app.Admin().PostAsync($"/api/admin/groups/{Guid.NewGuid()}/rotate-token", null)).StatusCode);
    }

    [Fact]
    public async Task Rename_and_archive()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Vecchio");
        var res = await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest("Nuovo", null));
        Assert.Equal("Nuovo", (await res.Content.ReadFromJsonAsync<AdminGroupDto>())!.Name);
        Assert.Equal("Nuovo", (await g.Client().GetFromJsonAsync<MeDto>("/api/me"))!.Group.Name);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await app.Admin().PutAsJsonAsync($"/api/admin/groups/{g.Id}", new UpdateGroupRequest("  ", null))).StatusCode);
    }

    [Fact]
    public async Task Delete_requires_exact_name_and_removes_all_data()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync("Da cancellare");
        var keep = await app.CreateGroupAsync("Da tenere");
        var a = await g.AddMemberAsync("Anna");
        await g.AddEntryAsync(Requests.Expense(a.Id, 100, a.Id));
        await keep.AddMemberAsync("Bruno");

        var wrong = new HttpRequestMessage(HttpMethod.Delete, $"/api/admin/groups/{g.Id}")
        {
            Content = JsonContent.Create(new DeleteGroupRequest("da cancellare")),
        };
        Assert.Equal(HttpStatusCode.BadRequest, (await app.Admin().SendAsync(wrong)).StatusCode);

        var ok = new HttpRequestMessage(HttpMethod.Delete, $"/api/admin/groups/{g.Id}")
        {
            Content = JsonContent.Create(new DeleteGroupRequest("Da cancellare")),
        };
        Assert.Equal(HttpStatusCode.NoContent, (await app.Admin().SendAsync(ok)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await g.Client().GetAsync("/api/me")).StatusCode);

        await using var conn = new NpgsqlConnection(app.ConnectionString);
        await conn.OpenAsync();
        foreach (var table in new[] { "members", "entries", "audit_events" })
        {
            await using var cmd = new NpgsqlCommand($"SELECT count(*) FROM {table} WHERE group_id = @g", conn);
            cmd.Parameters.AddWithValue("g", g.Id);
            Assert.Equal(0L, (long)(await cmd.ExecuteScalarAsync())!);
        }
        // L'altro gruppo e il suo storico restano.
        Assert.Single((await keep.Client().GetFromJsonAsync<List<MemberDto>>("/api/members"))!);
        Assert.NotEqual(0, (await keep.Client().GetFromJsonAsync<PagedResult<AuditEventDto>>("/api/audit"))!.TotalCount);
        // Fuori da quella transazione il trigger continua a rifiutare DELETE.
        await using var del = new NpgsqlCommand("DELETE FROM audit_events", conn);
        await Assert.ThrowsAsync<PostgresException>(() => del.ExecuteNonQueryAsync());
    }

    [Fact]
    public async Task Admin_disabled_without_token_in_development()
    {
        await using var app = new TestApp(new() { ["Admin:Token"] = "" }, environment: "Development");
        var res = await app.Admin().GetAsync("/api/admin/groups");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
    }
}
