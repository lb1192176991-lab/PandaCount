import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { GroupApi, MEMBER_HEADER, type Schemas, unwrap } from './api';
import { DeviceGroups } from './device-groups';
import { GroupSession } from './session';
import { Toasts } from './ui';

// Passkey (WebAuthn) facoltative per membro. Un membro con almeno una passkey è "protetto": il server accetta
// il suo nome solo insieme alla sessione verificata, cioè un cookie HttpOnly che questo codice non vede mai.
// Qui passano solo le opzioni e le risposte delle cerimonie WebAuthn: niente segreti, niente storage.

export type Passkey = Schemas['PasskeyDto'];
export type PasskeyState = Schemas['PasskeyStateDto'];

/** Perché le passkey si possono (o non si possono) usare in questa pagina. */
export type PasskeySupport = 'ok' | 'insecure' | 'unsupported';

interface WebAuthnHost {
  isSecureContext?: boolean;
  PublicKeyCredential?: unknown;
  navigator?: { credentials?: unknown };
}

export function passkeySupport(host: WebAuthnHost = globalThis): PasskeySupport {
  // Fuori da HTTPS (es. la porta in HTTP sulla rete di casa) il browser non espone WebAuthn.
  if (host.isSecureContext === false) return 'insecure';
  return typeof host.PublicKeyCredential === 'function' && !!host.navigator?.credentials ? 'ok' : 'unsupported';
}

export const SUPPORT_MESSAGE: Record<Exclude<PasskeySupport, 'ok'>, string> = {
  insecure: 'Le passkey funzionano solo in HTTPS: da questo indirizzo non si possono usare.',
  unsupported: 'Questo browser non supporta le passkey.',
};

/** Errore di una cerimonia WebAuthn, con il messaggio da mostrare. */
export class PasskeyError extends Error {
  constructor(
    message: string,
    /** L'utente ha chiuso la finestra del browser o il tempo è scaduto. */
    readonly cancelled = false,
  ) {
    super(message);
    this.name = 'PasskeyError';
  }
}

/** Messaggio per un errore di navigator.credentials (DOMException) durante la registrazione o l'accesso. */
export function passkeyErrorFrom(e: unknown, ceremony: 'create' | 'get'): PasskeyError {
  if (e instanceof PasskeyError) return e;
  const name = typeof e === 'object' && e !== null && 'name' in e ? String(e.name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'AbortError':
      return new PasskeyError(
        ceremony === 'get'
          ? 'Nessuna passkey usata: la richiesta è stata annullata, è scaduta, oppure su questo dispositivo non c’è la passkey di questo nome.'
          : 'Passkey non creata: la richiesta è stata annullata o è scaduta.',
        true,
      );
    case 'InvalidStateError':
      return new PasskeyError('Su questo dispositivo c’è già una passkey per questo nome.');
    case 'SecurityError':
      return new PasskeyError('Le passkey non funzionano da questo indirizzo: l’app va aperta dal suo indirizzo ufficiale, in HTTPS.');
    case 'NotSupportedError':
    case 'ConstraintError':
      return new PasskeyError('Questo dispositivo non può creare o usare la passkey richiesta (serve il blocco schermo con PIN, impronta o volto).');
    default:
      return new PasskeyError('La passkey non ha funzionato. Riprova.');
  }
}

// --- Formato JSON di WebAuthn ---------------------------------------------------------------
// I browser recenti convertono da soli (parseCreationOptionsFromJSON, parseRequestOptionsFromJSON, toJSON);
// per gli altri (es. Safari prima della 18.4) le stesse conversioni sono qui sotto.

export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64Url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

type Json = Record<string, unknown>;

function descriptors(list: unknown): PublicKeyCredentialDescriptor[] {
  return (Array.isArray(list) ? (list as Json[]) : []).map((c) => ({
    type: 'public-key',
    id: base64UrlToBytes(String(c['id'])),
    ...(Array.isArray(c['transports']) ? { transports: c['transports'] as AuthenticatorTransport[] } : {}),
  }));
}

export function creationOptionsFromJson(json: unknown): PublicKeyCredentialCreationOptions {
  const o = json as Json;
  const user = o['user'] as Json;
  return {
    ...(o as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64UrlToBytes(String(o['challenge'])),
    user: { ...(user as unknown as PublicKeyCredentialUserEntity), id: base64UrlToBytes(String(user['id'])) },
    excludeCredentials: descriptors(o['excludeCredentials']),
  };
}

export function requestOptionsFromJson(json: unknown): PublicKeyCredentialRequestOptions {
  const o = json as Json;
  return {
    ...(o as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64UrlToBytes(String(o['challenge'])),
    allowCredentials: descriptors(o['allowCredentials']),
  };
}

/** Come PublicKeyCredential.toJSON(): i buffer diventano base64url. */
export function credentialToJson(credential: PublicKeyCredential): Json {
  const r = credential.response;
  const response: Json = { clientDataJSON: bytesToBase64Url(r.clientDataJSON) };
  if ('attestationObject' in r) {
    const att = r as AuthenticatorAttestationResponse;
    response['attestationObject'] = bytesToBase64Url(att.attestationObject);
    response['transports'] = typeof att.getTransports === 'function' ? att.getTransports() : [];
  } else {
    const assertion = r as AuthenticatorAssertionResponse;
    response['authenticatorData'] = bytesToBase64Url(assertion.authenticatorData);
    response['signature'] = bytesToBase64Url(assertion.signature);
    if (assertion.userHandle?.byteLength) response['userHandle'] = bytesToBase64Url(assertion.userHandle);
  }
  return {
    id: credential.id,
    rawId: bytesToBase64Url(credential.rawId),
    type: credential.type,
    ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
    response,
    clientExtensionResults: {},
  };
}

interface NativeJson {
  parseCreationOptionsFromJSON?: (json: PublicKeyCredentialCreationOptionsJSON) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (json: PublicKeyCredentialRequestOptionsJSON) => PublicKeyCredentialRequestOptions;
}

function toJson(credential: Credential | null, ceremony: 'create' | 'get'): Json {
  if (!credential) throw passkeyErrorFrom({ name: 'NotAllowedError' }, ceremony);
  const pk = credential as PublicKeyCredential;
  return typeof pk.toJSON === 'function' ? (pk.toJSON() as unknown as Json) : credentialToJson(pk);
}

async function createCredential(options: unknown): Promise<Json> {
  try {
    const native = PublicKeyCredential as unknown as NativeJson;
    const publicKey = native.parseCreationOptionsFromJSON
      ? native.parseCreationOptionsFromJSON(options as PublicKeyCredentialCreationOptionsJSON)
      : creationOptionsFromJson(options);
    return toJson(await navigator.credentials.create({ publicKey }), 'create');
  } catch (e) {
    throw passkeyErrorFrom(e, 'create');
  }
}

async function getCredential(options: unknown): Promise<Json> {
  try {
    const native = PublicKeyCredential as unknown as NativeJson;
    const publicKey = native.parseRequestOptionsFromJSON
      ? native.parseRequestOptionsFromJSON(options as PublicKeyCredentialRequestOptionsJSON)
      : requestOptionsFromJson(options);
    return toJson(await navigator.credentials.get({ publicKey }), 'get');
  } catch (e) {
    throw passkeyErrorFrom(e, 'get');
  }
}

/**
 * Le chiamate delle passkey partono senza X-PandaCount-Member: il membro sta nel corpo o nella sessione
 * verificata, e con l'header di un nome protetto non ancora verificato il server risponderebbe 403.
 */
const NO_MEMBER = { [MEMBER_HEADER]: '' };

/** Stato delle passkey del gruppo attivo e cerimonie di registrazione e accesso. */
@Injectable({ providedIn: 'root' })
export class Passkeys {
  private readonly api = inject(GroupApi);
  private readonly session = inject(GroupSession);
  private readonly devices = inject(DeviceGroups);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);

  readonly support: PasskeySupport = passkeySupport();
  private readonly state = signal<{ groupId: string; value: PasskeyState } | null>(null);
  private readonly current = computed(() => {
    const s = this.state();
    return s && s.groupId === this.session.group()?.groupId ? s.value : null;
  });

  /** Il server ha le passkey configurate (Passkeys__RpId). */
  readonly enabled = computed(() => this.current()?.enabled ?? false);
  /** Si possono registrare e usare passkey da questa pagina. */
  readonly usable = computed(() => this.enabled() && this.support === 'ok');
  private readonly protectedIds = computed(() => new Set(this.current()?.protectedMemberIds ?? []));
  /** Membro verificato in questo browser (sessione aperta con la passkey), se c'è. */
  readonly verifiedMemberId = computed(() => this.current()?.verifiedMemberId ?? null);
  /** Passkey del membro verificato. */
  readonly mine = computed(() => this.current()?.passkeys ?? []);

  private refreshing: Promise<void> | null = null;

  constructor() {
    // Stato ricaricato quando il gruppo attivo ha finito di caricare.
    effect(() => {
      const groupId = this.session.group()?.groupId;
      const loaded = this.session.loadState() === 'loaded';
      if (groupId && loaded) untracked(() => void this.refresh().catch(() => undefined));
    });

    // 403 su una chiamata qualsiasi: il nome scelto è stato protetto altrove o la sessione verificata è finita.
    this.api.client.use({
      onResponse: ({ request, response }) => {
        if (response.status === 403 && request.headers.get(MEMBER_HEADER)) void this.refresh().catch(() => undefined);
        return response;
      },
    });

    // Nome protetto scelto su questo dispositivo senza sessione verificata: si torna a "Chi sei?".
    effect(() => {
      const memberId = this.session.memberId();
      if (!memberId || !this.current() || !this.protectedIds().has(memberId) || this.verifiedMemberId() === memberId) return;
      untracked(() => this.backToWho());
    });
  }

  isProtected(memberId: string | null | undefined): boolean {
    return !!memberId && this.protectedIds().has(memberId);
  }

  /** Il nome si può usare subito su questo dispositivo: non è protetto, oppure la sua sessione è aperta. */
  canUse(memberId: string): boolean {
    return !this.isProtected(memberId) || this.verifiedMemberId() === memberId;
  }

  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const groupId = this.session.group()?.groupId;
    if (!groupId) return Promise.resolve();
    const p = unwrap(this.api.client.GET('/api/passkeys', { headers: NO_MEMBER }))
      .then((value) => {
        if (this.session.group()?.groupId === groupId) this.state.set({ groupId, value });
      })
      .finally(() => {
        if (this.refreshing === p) this.refreshing = null;
      });
    this.refreshing = p;
    return p;
  }

  /** Crea una passkey per il membro e apre la sessione verificata. */
  async register(memberId: string, name: string): Promise<void> {
    const { challengeId, options } = await unwrap(
      this.api.client.POST('/api/passkeys/register/options', { body: { memberId }, headers: NO_MEMBER }),
    );
    const credential = await createCredential(options);
    await unwrap(
      this.api.client.POST('/api/passkeys/register', { body: { challengeId, credential, name: name.trim() || null }, headers: NO_MEMBER }),
    );
    await this.refresh();
  }

  /** Verifica la passkey del membro e apre la sessione verificata. */
  async login(memberId: string): Promise<void> {
    const { challengeId, options } = await unwrap(
      this.api.client.POST('/api/passkeys/login/options', { body: { memberId }, headers: NO_MEMBER }),
    );
    const credential = await getCredential(options);
    await unwrap(this.api.client.POST('/api/passkeys/login', { body: { challengeId, credential }, headers: NO_MEMBER }));
    await this.refresh();
  }

  async remove(passkeyId: string): Promise<void> {
    await unwrap(this.api.client.DELETE('/api/passkeys/{id}', { params: { path: { id: passkeyId } }, headers: NO_MEMBER }));
    await this.refresh();
  }

  /** Chiude la sessione verificata su questo dispositivo. */
  async logout(): Promise<void> {
    await unwrap(this.api.client.POST('/api/passkeys/logout', { headers: NO_MEMBER }));
    await this.refresh();
  }

  private backToWho(): void {
    const g = this.session.group();
    if (!g) return;
    const name = this.session.self()?.name;
    this.devices.update(g.groupId, { memberId: null, whoChosen: false });
    this.session.refresh().catch(() => undefined);
    this.toasts.show(
      name ? `Il nome «${name}» è protetto da una passkey: per usarlo serve la verifica.` : 'Questo nome è protetto da una passkey: per usarlo serve la verifica.',
      'info',
    );
    void this.router.navigateByUrl('/chi-sei');
  }
}
