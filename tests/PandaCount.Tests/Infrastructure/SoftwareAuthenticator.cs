using System.Buffers.Binary;
using System.Formats.Cbor;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace PandaCount.Tests.Infrastructure;

/// <summary>
/// Autenticatore WebAuthn software per i test: una credenziale ES256 (P-256) che produce le stesse risposte
/// JSON di <c>PublicKeyCredential.toJSON()</c> nel browser. Attestazione "none". Le proprietà pubbliche
/// permettono di simulare i casi sbagliati (origine diversa, verifica utente mancante, contatore fermo...).
/// </summary>
public sealed class SoftwareAuthenticator : IDisposable
{
    private const byte UserPresent = 0x01;
    private const byte UserVerifiedFlag = 0x04;
    private const byte BackupEligibleFlag = 0x08;
    private const byte BackedUpFlag = 0x10;
    private const byte AttestedCredentialData = 0x40;

    private ECDsa _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);

    public byte[] CredentialId { get; } = RandomNumberGenerator.GetBytes(32);
    public string Origin { get; set; } = "https://localhost";
    public bool UserVerified { get; set; } = true;

    /// <summary>Passkey sincronizzata (flag BE e BS), come quelle di iCloud o Google.</summary>
    public bool Synced { get; set; }

    /// <summary>Contatore di firme: 0 = l'autenticatore non lo usa (passkey sincronizzate).</summary>
    public uint SignCount { get; set; }

    /// <summary>Se true il contatore cresce a ogni firma.</summary>
    public bool CountsSignatures { get; set; }

    /// <summary>User handle restituito all'accesso (l'id utente ricevuto in registrazione).</summary>
    public byte[]? UserHandle { get; set; }

    /// <summary>Sostituisce la chiave privata: le firme successive non corrispondono più alla chiave registrata.</summary>
    public void ReplaceKey()
    {
        _key.Dispose();
        _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    }

    /// <summary>Risposta a <c>navigator.credentials.create()</c> per le opzioni ricevute dal server.</summary>
    public JsonElement Create(JsonElement options)
    {
        var rpId = options.GetProperty("rp").GetProperty("id").GetString()!;
        UserHandle = FromBase64Url(options.GetProperty("user").GetProperty("id").GetString()!);
        var clientData = ClientData("webauthn.create", options.GetProperty("challenge").GetString()!);

        var authData = new List<byte>();
        authData.AddRange(SHA256.HashData(Encoding.UTF8.GetBytes(rpId)));
        authData.Add((byte)(Flags() | AttestedCredentialData));
        authData.AddRange(BigEndian(SignCount));
        authData.AddRange(new byte[16]); // AAGUID a zero: nessuna attestazione
        authData.AddRange([(byte)(CredentialId.Length >> 8), (byte)CredentialId.Length]);
        authData.AddRange(CredentialId);
        authData.AddRange(CosePublicKey());

        var cbor = new CborWriter(CborConformanceMode.Ctap2Canonical);
        cbor.WriteStartMap(3);
        cbor.WriteTextString("fmt");
        cbor.WriteTextString("none");
        cbor.WriteTextString("attStmt");
        cbor.WriteStartMap(0);
        cbor.WriteEndMap();
        cbor.WriteTextString("authData");
        cbor.WriteByteString(authData.ToArray());
        cbor.WriteEndMap();

        return Credential(new JsonObject
        {
            ["clientDataJSON"] = ToBase64Url(clientData),
            ["attestationObject"] = ToBase64Url(cbor.Encode()),
            ["transports"] = new JsonArray("internal", "hybrid"),
        });
    }

    /// <summary>Risposta a <c>navigator.credentials.get()</c> per le opzioni ricevute dal server.</summary>
    public JsonElement Get(JsonElement options)
    {
        var rpId = options.GetProperty("rpId").GetString()!;
        var clientData = ClientData("webauthn.get", options.GetProperty("challenge").GetString()!);
        if (CountsSignatures) SignCount++;

        var authData = new List<byte>();
        authData.AddRange(SHA256.HashData(Encoding.UTF8.GetBytes(rpId)));
        authData.Add(Flags());
        authData.AddRange(BigEndian(SignCount));

        var signed = authData.Concat(SHA256.HashData(clientData)).ToArray();
        var signature = _key.SignData(signed, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);

        var response = new JsonObject
        {
            ["clientDataJSON"] = ToBase64Url(clientData),
            ["authenticatorData"] = ToBase64Url(authData.ToArray()),
            ["signature"] = ToBase64Url(signature),
        };
        if (UserHandle is not null) response["userHandle"] = ToBase64Url(UserHandle);
        return Credential(response);
    }

    private JsonElement Credential(JsonObject response)
    {
        var id = ToBase64Url(CredentialId);
        var credential = new JsonObject
        {
            ["id"] = id,
            ["rawId"] = id,
            ["type"] = "public-key",
            ["authenticatorAttachment"] = "platform",
            ["response"] = response,
            ["clientExtensionResults"] = new JsonObject(),
        };
        return JsonSerializer.SerializeToElement(credential);
    }

    private byte Flags() => (byte)(UserPresent | (UserVerified ? UserVerifiedFlag : 0) | (Synced ? BackupEligibleFlag | BackedUpFlag : 0));

    private byte[] ClientData(string type, string challenge) => Encoding.UTF8.GetBytes(new JsonObject
    {
        ["type"] = type,
        ["challenge"] = challenge,
        ["origin"] = Origin,
        ["crossOrigin"] = false,
    }.ToJsonString());

    /// <summary>Chiave pubblica in formato COSE (EC2, ES256, P-256).</summary>
    private byte[] CosePublicKey()
    {
        var p = _key.ExportParameters(false);
        var cbor = new CborWriter(CborConformanceMode.Ctap2Canonical);
        cbor.WriteStartMap(5);
        cbor.WriteInt32(1);  // kty
        cbor.WriteInt32(2);  // EC2
        cbor.WriteInt32(3);  // alg
        cbor.WriteInt32(-7); // ES256
        cbor.WriteInt32(-1); // crv
        cbor.WriteInt32(1);  // P-256
        cbor.WriteInt32(-2); // x
        cbor.WriteByteString(p.Q.X!);
        cbor.WriteInt32(-3); // y
        cbor.WriteByteString(p.Q.Y!);
        cbor.WriteEndMap();
        return cbor.Encode();
    }

    private static byte[] BigEndian(uint value)
    {
        var bytes = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(bytes, value);
        return bytes;
    }

    public static string ToBase64Url(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] FromBase64Url(string text)
    {
        var s = text.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(s.PadRight(s.Length + (4 - s.Length % 4) % 4, '='));
    }

    public void Dispose() => _key.Dispose();
}
