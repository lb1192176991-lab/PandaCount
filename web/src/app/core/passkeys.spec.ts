import type { AuditEvent } from './api';
import { describeEvent } from './audit';
import {
  PasskeyError,
  base64UrlToBytes,
  bytesToBase64Url,
  creationOptionsFromJson,
  credentialToJson,
  passkeyErrorFrom,
  passkeySupport,
  requestOptionsFromJson,
} from './passkeys';

const bytes = (...values: number[]) => new Uint8Array(values);

describe('passkey: formato JSON di WebAuthn', () => {
  it('base64url ↔ byte, senza padding e con i caratteri - e _', () => {
    const data = bytes(0xfb, 0xff, 0xfe, 0x00, 0x01);
    const text = bytesToBase64Url(data);
    expect(text).toBe('-__-AAE');
    expect(Array.from(base64UrlToBytes(text))).toEqual(Array.from(data));
    expect(bytesToBase64Url(data.buffer)).toBe(text);
    expect(base64UrlToBytes('').byteLength).toBe(0);
  });

  it('opzioni di registrazione: challenge, id utente e credenziali escluse diventano buffer', () => {
    const o = creationOptionsFromJson({
      rp: { id: 'count.example.org', name: 'PandaCount' },
      user: { id: 'AQID', name: 'Anna · Vacanze', displayName: 'Anna' },
      challenge: 'BAUG',
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      excludeCredentials: [{ type: 'public-key', id: 'BwgJ', transports: ['internal'] }],
    });
    expect(Array.from(new Uint8Array(o.challenge as ArrayBuffer))).toEqual([4, 5, 6]);
    expect(Array.from(new Uint8Array(o.user.id as ArrayBuffer))).toEqual([1, 2, 3]);
    expect(o.user.displayName).toBe('Anna');
    expect(o.rp.id).toBe('count.example.org');
    expect(o.authenticatorSelection?.userVerification).toBe('required');
    expect(Array.from(new Uint8Array(o.excludeCredentials![0].id as ArrayBuffer))).toEqual([7, 8, 9]);
    expect(o.excludeCredentials![0].transports).toEqual(['internal']);
  });

  it('opzioni di accesso: challenge e credenziali ammesse diventano buffer', () => {
    const o = requestOptionsFromJson({ rpId: 'count.example.org', challenge: 'BAUG', userVerification: 'required', allowCredentials: [{ type: 'public-key', id: 'BwgJ' }] });
    expect(Array.from(new Uint8Array(o.challenge as ArrayBuffer))).toEqual([4, 5, 6]);
    expect(o.userVerification).toBe('required');
    expect(o.allowCredentials).toHaveLength(1);
    expect(requestOptionsFromJson({ challenge: 'BAUG' }).allowCredentials).toEqual([]);
  });

  it('risposta di registrazione e di accesso come PublicKeyCredential.toJSON()', () => {
    const created = credentialToJson({
      id: 'BwgJ',
      rawId: bytes(7, 8, 9).buffer,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: { clientDataJSON: bytes(1).buffer, attestationObject: bytes(2).buffer, getTransports: () => ['internal'] },
    } as unknown as PublicKeyCredential);
    expect(created).toEqual({
      id: 'BwgJ',
      rawId: 'BwgJ',
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: { clientDataJSON: 'AQ', attestationObject: 'Ag', transports: ['internal'] },
      clientExtensionResults: {},
    });

    const asserted = credentialToJson({
      id: 'BwgJ',
      rawId: bytes(7, 8, 9).buffer,
      type: 'public-key',
      authenticatorAttachment: null,
      response: { clientDataJSON: bytes(1).buffer, authenticatorData: bytes(3).buffer, signature: bytes(4).buffer, userHandle: bytes(5).buffer },
    } as unknown as PublicKeyCredential);
    expect(asserted['response']).toEqual({ clientDataJSON: 'AQ', authenticatorData: 'Aw', signature: 'BA', userHandle: 'BQ' });
    expect('authenticatorAttachment' in asserted).toBe(false);
  });
});

describe('passkey: disponibilità e messaggi', () => {
  it('fuori da HTTPS o senza WebAuthn le passkey non sono disponibili', () => {
    const credentials = {};
    expect(passkeySupport({ isSecureContext: true, PublicKeyCredential: class {}, navigator: { credentials } })).toBe('ok');
    expect(passkeySupport({ isSecureContext: false, PublicKeyCredential: class {}, navigator: { credentials } })).toBe('insecure');
    expect(passkeySupport({ isSecureContext: true, navigator: { credentials } })).toBe('unsupported');
    expect(passkeySupport({ isSecureContext: true, PublicKeyCredential: class {}, navigator: {} })).toBe('unsupported');
  });

  it('gli errori del browser diventano messaggi chiari', () => {
    const cancelled = passkeyErrorFrom(new DOMException('x', 'NotAllowedError'), 'get');
    expect(cancelled).toBeInstanceOf(PasskeyError);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.message).toContain('su questo dispositivo non c’è la passkey');
    expect(passkeyErrorFrom(new DOMException('x', 'NotAllowedError'), 'create').message).toContain('Passkey non creata');
    expect(passkeyErrorFrom(new DOMException('x', 'InvalidStateError'), 'create').message).toContain('c’è già una passkey');
    expect(passkeyErrorFrom(new DOMException('x', 'SecurityError'), 'get').message).toContain('HTTPS');
    expect(passkeyErrorFrom(new Error('boh'), 'get').cancelled).toBe(false);
    const same = new PasskeyError('già pronto');
    expect(passkeyErrorFrom(same, 'get')).toBe(same);
  });
});

describe('storico: passkey e marcatore "verificato"', () => {
  const event = (over: Partial<AuditEvent>): AuditEvent => ({
    id: 1,
    createdAt: '2026-12-06T10:00:00Z',
    actor: 'Anna',
    actorMemberId: 'm1',
    actorVerified: false,
    action: 'created',
    entityType: 'member',
    entityId: 'm1',
    before: null,
    after: null,
    ...over,
  });

  it('gli eventi di un membro protetto sono marcati come verificati, gli altri no', () => {
    expect(describeEvent(event({ actorVerified: true, after: { name: 'Anna' } }), 'EUR').verified).toBe(true);
    expect(describeEvent(event({ after: { name: 'Anna' } }), 'EUR').verified).toBe(false);
  });

  it('descrive registrazione, rimozione e azzeramento delle passkey', () => {
    const registered = describeEvent(event({ action: 'passkeyRegistered', actorVerified: true, after: { id: 'm1', name: 'Anna', passkey: 'Telefono' } }), 'EUR');
    expect(registered).toMatchObject({ icon: 'lock', subject: 'Anna', verified: true, details: ['Passkey: Telefono'] });
    expect(registered.summary).toBe('ha aggiunto una passkey per proteggere il nome');

    const removed = describeEvent(event({ action: 'passkeyRemoved', before: { id: 'm1', name: 'Anna', passkey: 'Telefono' } }), 'EUR');
    expect(removed).toMatchObject({ icon: 'trash', subject: 'Anna', summary: 'ha rimosso una passkey dal nome' });

    const one = describeEvent(event({ actor: 'admin', actorMemberId: null, action: 'passkeysReset', before: { id: 'm1', name: 'Anna', passkeys: 1 } }), 'EUR');
    expect(one).toMatchObject({ actor: 'admin', subject: 'Anna', summary: 'ha azzerato le passkey del nome' });
    expect(one.details).toEqual(['1 passkey rimossa', 'il nome non è più protetto']);
    const many = describeEvent(event({ action: 'passkeysReset', before: { id: 'm1', name: 'Anna', passkeys: 3 } }), 'EUR');
    expect(many.details[0]).toBe('3 passkey rimosse');
  });
});
