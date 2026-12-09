using System.Net;
using System.Net.Http.Json;
using Npgsql;
using PandaCount.Api.Infrastructure;
using PandaCount.Shared;
using PandaCount.Tests.Infrastructure;
using static PandaCount.Tests.Infrastructure.Http;

namespace PandaCount.Tests;

/// <summary>Dati di pagamento dei membri (IBAN, PayPal.me, nota): validazione, nomi protetti, storico e annullamento.</summary>
public class MemberPaymentTests
{
    // IBAN di esempio con il controllo modulo 97 corretto.
    private const string ItalianIban = "IT60X0542811101000000123456";
    private const string GermanIban = "DE89370400440532013000";

    private static Task<HttpResponseMessage> PutAsync(HttpClient c, Guid memberId, UpdateMemberRequest req) =>
        c.PutAsJsonAsync($"/api/members/{memberId}", req);

    private static async Task<MemberDto> PutOkAsync(HttpClient c, Guid memberId, UpdateMemberRequest req)
    {
        var res = await PutAsync(c, memberId, req);
        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}: {await res.Content.ReadAsStringAsync()}");
        return (await res.Content.ReadFromJsonAsync<MemberDto>())!;
    }

    private static async Task<MemberDto> MemberAsync(TestGroup g, Guid id) =>
        (await g.Client().GetFromJsonAsync<MemberDto>($"/api/members/{id}"))!;

    // --- Regole pure ----------------------------------------------------------------------------

    [Theory]
    [InlineData("IT60X0542811101000000123456")]
    [InlineData("GB82WEST12345698765432")]
    [InlineData("DE89370400440532013000")]
    [InlineData("NO9386011117947")]
    [InlineData("LC55HEMM000100010012001200023015")]
    public void Valid_ibans_pass_the_mod97_check(string iban) => Assert.True(PaymentDetails.IsValidIban(iban));

    [Theory]
    [InlineData("IT60X0542811101000000123457")] // una cifra cambiata
    [InlineData("IT06X0542811101000000123456")] // cifre di controllo scambiate
    [InlineData("1T60X0542811101000000123456")] // paese non in lettere
    [InlineData("ITX0X0542811101000000123456")] // controllo non in cifre
    [InlineData("IT60X05428111010000001234-6")]
    [InlineData("NO938601111794")] // troppo corto
    [InlineData("it60x0542811101000000123456")] // non normalizzato
    public void Invalid_ibans_are_refused(string iban) => Assert.False(PaymentDetails.IsValidIban(iban));

    [Theory]
    [InlineData(" it60 x054 2811 1010 0000 0123 456 ", ItalianIban)]
    [InlineData("DE89 3704 0044 0532 0130 00", GermanIban)]
    [InlineData("", null)]
    [InlineData("   ", null)]
    public void Iban_is_normalized(string input, string? expected)
    {
        var result = PaymentDetails.ValidateIban(input);
        Assert.True(result.IsValid, result.Error);
        Assert.Equal(expected, result.Value);
    }

    [Theory]
    [InlineData("mariorossi", "mariorossi")]
    [InlineData(" MarioRossi ", "MarioRossi")]
    [InlineData("@mariorossi", "mariorossi")]
    [InlineData("paypal.me/mariorossi", "mariorossi")]
    [InlineData("https://paypal.me/mariorossi/", "mariorossi")]
    [InlineData("https://www.paypal.me/Mario82", "Mario82")]
    [InlineData("", null)]
    public void Paypal_me_accepts_the_name_or_the_whole_link(string input, string? expected)
    {
        var result = PaymentDetails.ValidatePaypalMe(input);
        Assert.True(result.IsValid, result.Error);
        Assert.Equal(expected, result.Value);
    }

    [Theory]
    [InlineData("mario rossi")]
    [InlineData("mario.rossi")]
    [InlineData("https://paypal.me/mariorossi/10EUR")]
    [InlineData("https://example.com/mariorossi")]
    [InlineData("abcdefghijklmnopqrstu")] // 21 caratteri
    [InlineData("paypal.me/")]
    [InlineData("<script>")]
    public void Paypal_me_refuses_anything_but_letters_and_digits(string input) =>
        Assert.False(PaymentDetails.ValidatePaypalMe(input).IsValid);

    // --- API ------------------------------------------------------------------------------------

    [Fact]
    public async Task Payment_details_are_validated_normalized_kept_and_cleared()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        Assert.Null(anna.Payment);

        var saved = await PutOkAsync(g.Client(), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(
            " it60 x054 2811 1010 0000 0123 456 ", "https://paypal.me/AnnaR", "  Satispay: 333 1234567  ")));
        Assert.Equal(new MemberPaymentDto(ItalianIban, "AnnaR", "Satispay: 333 1234567"), saved.Payment);
        Assert.Equal(saved.Payment, (await MemberAsync(g, anna.Id)).Payment);
        Assert.Equal(saved.Payment, (await MembersAsync(g)).Single().Payment);

        // Un errore per campo; non cambia nulla.
        var res = await PutAsync(g.Client(), anna.Id, new UpdateMemberRequest(Name: "Annalisa", Payment: new MemberPaymentDto(
            "IT60X0542811101000000123457", "anna rossi", new string('x', PaymentDetails.MaxNoteLength + 1))));
        var errors = await ValidationErrorsAsync(res);
        Assert.Contains("non è valido", errors["payment.iban"].Single());
        Assert.Contains("lettere e cifre", errors["payment.paypalMe"].Single());
        Assert.Contains("al massimo 200", errors["payment.note"].Single());
        Assert.Contains("caratteri non ammessi",
            (await ValidationErrorsAsync(await PutAsync(g.Client(), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(Note: "riga\nnuova")))))["payment.note"].Single());
        Assert.Contains("da 15 a 34",
            (await ValidationErrorsAsync(await PutAsync(g.Client(), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(Iban: "IT60")))))["payment.iban"].Single());
        var unchanged = await MemberAsync(g, anna.Id);
        Assert.Equal(("Anna", saved.Payment), (unchanged.Name, unchanged.Payment));

        // Senza "payment" i dati restano; con "payment" si sostituiscono tutti (un campo vuoto lo toglie).
        Assert.Equal(saved.Payment, (await PutOkAsync(g.Client(), anna.Id, new UpdateMemberRequest(Name: "Annalisa"))).Payment);
        var onlyNote = await PutOkAsync(g.Client(), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto("", null, "Contanti")));
        Assert.Equal(new MemberPaymentDto(null, null, "Contanti"), onlyNote.Payment);
        Assert.Null((await PutOkAsync(g.Client(), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto()))).Payment);
        Assert.Null((await MemberAsync(g, anna.Id)).Payment);
    }

    [Fact]
    public async Task Changes_are_in_the_history_and_can_be_reverted()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var first = new MemberPaymentDto(ItalianIban, "AnnaR", null);
        await PutOkAsync(g.Client(anna.Id), anna.Id, new UpdateMemberRequest(Payment: first));
        await PutOkAsync(g.Client(anna.Id), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(GermanIban, null, "Solo bonifico")));
        // Gli stessi dati di nuovo: nessun evento.
        await PutOkAsync(g.Client(anna.Id), anna.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(GermanIban, " ", "Solo bonifico")));

        var updates = await AuditAsync(g, $"&action=updated&entityId={anna.Id}");
        Assert.Equal(2, updates.Count);
        var last = updates[0];
        Assert.Equal("Anna", last.Actor);
        Assert.Equal(ItalianIban, last.Before!.Value.GetProperty("payment").GetProperty("iban").GetString());
        Assert.Equal(GermanIban, last.After!.Value.GetProperty("payment").GetProperty("iban").GetString());
        Assert.Equal("Solo bonifico", last.After.Value.GetProperty("payment").GetProperty("note").GetString());

        // Annullare riporta i dati di prima, con un evento nuovo.
        var revert = await g.Client().PostAsync($"/api/audit/{last.Id}/revert", null);
        Assert.True(revert.IsSuccessStatusCode, await revert.Content.ReadAsStringAsync());
        Assert.Equal(first, (await MemberAsync(g, anna.Id)).Payment);
        var again = await g.Client().PostAsync($"/api/audit/{last.Id}/revert", null);
        Assert.Equal(HttpStatusCode.Conflict, again.StatusCode);

        // Annullare il primo inserimento li toglie.
        var revertFirst = await g.Client().PostAsync($"/api/audit/{updates[1].Id}/revert", null);
        Assert.True(revertFirst.IsSuccessStatusCode, await revertFirst.Content.ReadAsStringAsync());
        Assert.Null((await MemberAsync(g, anna.Id)).Payment);
    }

    [Fact]
    public async Task Old_history_events_without_payment_details_leave_them_as_they_are()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        await PutOkAsync(g.Client(), anna.Id, new UpdateMemberRequest(Name: "Annalisa", Payment: new MemberPaymentDto(Iban: ItalianIban)));

        // Un evento scritto da una versione precedente: lo snapshot del membro non ha "payment".
        await using (var conn = new NpgsqlConnection(app.ConnectionString))
        {
            await conn.OpenAsync();
            await using var cmd = new NpgsqlCommand(
                """
                INSERT INTO audit_events (group_id, created_at, actor, action, entity_type, entity_id, "before", "after", actor_verified)
                VALUES (@g, now(), 'anonimo', 'updated', 'member', @id, @before::jsonb, @after::jsonb, false)
                """, conn);
            cmd.Parameters.AddWithValue("g", g.Id);
            cmd.Parameters.AddWithValue("id", anna.Id.ToString());
            cmd.Parameters.AddWithValue("before", $$"""{"id":"{{anna.Id}}","name":"Anna","isArchived":false,"createdAt":"{{anna.CreatedAt:O}}"}""");
            cmd.Parameters.AddWithValue("after", $$"""{"id":"{{anna.Id}}","name":"Annalisa","isArchived":false,"createdAt":"{{anna.CreatedAt:O}}"}""");
            await cmd.ExecuteNonQueryAsync();
        }
        var old = (await AuditAsync(g, $"&action=updated&entityId={anna.Id}"))[0];
        Assert.False(old.Before!.Value.TryGetProperty("payment", out _));

        var res = await g.Client().PostAsync($"/api/audit/{old.Id}/revert", null);
        Assert.True(res.IsSuccessStatusCode, await res.Content.ReadAsStringAsync());
        var member = await MemberAsync(g, anna.Id);
        Assert.Equal("Anna", member.Name);
        Assert.Equal(ItalianIban, member.Payment?.Iban);
    }

    [Fact]
    public async Task Protected_member_payment_details_are_changed_only_with_its_key()
    {
        await using var app = new TestApp();
        var g = await app.CreateGroupAsync();
        var anna = await g.AddMemberAsync("Anna");
        var bruno = await g.AddMemberAsync("Bruno");
        var key = Secrets.GenerateToken();
        var register = new HttpRequestMessage(HttpMethod.Post, $"/api/members/{anna.Id}/keys") { Content = JsonContent.Create(new { }) };
        register.Headers.Add(PandaCountHeaders.NewMemberKey, key);
        Assert.Equal(HttpStatusCode.Created, (await g.Client(anna.Id).SendAsync(register)).StatusCode);
        var self = g.Client(anna.Id);
        self.DefaultRequestHeaders.Add(PandaCountHeaders.MemberKey, key);

        var payment = new UpdateMemberRequest(Payment: new MemberPaymentDto(Iban: GermanIban));
        foreach (var other in new[] { g.Client(), g.Client(bruno.Id) })
        {
            var res = await PutAsync(other, anna.Id, payment);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
            Assert.Equal(ProblemCodes.MemberProtected, await ProblemCodeAsync(res));
        }
        Assert.Null((await MemberAsync(g, anna.Id)).Payment);

        var saved = await PutOkAsync(self, anna.Id, payment);
        Assert.Equal(GermanIban, saved.Payment?.Iban);
        Assert.True(saved.IsProtected);
        Assert.True((await AuditAsync(g, $"&action=updated&entityId={anna.Id}"))[0].ActorVerified);
        // Tutti li vedono; i membri non protetti restano modificabili da tutti.
        Assert.Equal(GermanIban, (await MembersAsync(g)).Single(m => m.Id == anna.Id).Payment?.Iban);
        await PutOkAsync(self, bruno.Id, new UpdateMemberRequest(Payment: new MemberPaymentDto(PaypalMe: "bruno")));

        // Annullare la modifica di un membro protetto: solo con la chiave.
        var ev = (await AuditAsync(g, $"&action=updated&entityId={anna.Id}"))[0];
        Assert.Equal(HttpStatusCode.Forbidden, (await g.Client().PostAsync($"/api/audit/{ev.Id}/revert", null)).StatusCode);
        Assert.True((await self.PostAsync($"/api/audit/{ev.Id}/revert", null)).IsSuccessStatusCode);
        Assert.Null((await MemberAsync(g, anna.Id)).Payment);
    }
}
