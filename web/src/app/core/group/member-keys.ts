import { Injectable, inject } from '@angular/core';
import { type ApiClient, ApiError, GroupApi, MEMBER_KEY_HEADER, type Member, type MemberKey, NEW_MEMBER_KEY_HEADER, credentialHeaders, unwrap } from '../http/api';
import { DeviceGroups, type SavedGroup, memberKeyOf } from './device-groups';
import { type PersonalLink, isMemberKey, personalLinkUrl } from './link';

// Protezione facoltativa del proprio nome con una chiave segreta salvata su questo dispositivo.
// La chiave la genera il dispositivo, va al server una volta sola (in un header: il server ne salva solo
// l'hash) e resta in localStorage accanto al token del gruppo. Da quel momento accompagna
// X-PandaCount-Member in ogni richiesta. Non finisce mai in un URL, nei log o in Cache Storage.

/** Byte casuali di una chiave: 32 = 256 bit, come il token del gruppo. */
export const MEMBER_KEY_BYTES = 32;

/** Chiave nuova: 256 bit da `crypto.getRandomValues`, in base64url senza padding (43 caratteri). */
export function generateMemberKey(random: Pick<Crypto, 'getRandomValues'> = crypto): string {
  const bytes = random.getRandomValues(new Uint8Array(MEMBER_KEY_BYTES));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Un nome protetto si può scegliere in "Chi sei?" solo se questo dispositivo ne ha la chiave. */
export function canUseMember(group: Pick<SavedGroup, 'memberKeys'> | null, member: { id: string; isProtected?: boolean }): boolean {
  return !member.isProtected || memberKeyOf(group, member.id) !== null;
}

/** Chiave mandata al server per il membro di cui non si è ancora vista la risposta, se c'è. */
export function pendingKeyOf(group: Pick<SavedGroup, 'pendingKeys'> | null | undefined, memberId: string): string | null {
  const key = group?.pendingKeys?.[memberId.toLowerCase()];
  return typeof key === 'string' && isMemberKey(key) ? key : null;
}

/**
 * Il server ha risposto di no e riprovare non cambia nulla. Rete assente, limite delle richieste (429) ed
 * errori del server (5xx) non dicono se la richiesta è stata eseguita: lì la chiave in attesa resta.
 * La stessa regola è ripetuta in reconcilePendingKeys (pending-keys.ts), che per il peso del bundle non
 * importa valori da qui: se cambia una, va cambiata anche l'altra.
 */
function isDefinitive(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

/**
 * Chiede al server se riconosce `key` come chiave di dispositivo del membro (una lettura, con la chiave in
 * un header). false solo su un no esplicito; se non si riesce a saperlo (rete, 429, 5xx) l'errore passa.
 */
async function serverAccepts(client: ApiClient, token: string, memberId: string, key: string): Promise<boolean> {
  try {
    await unwrap(
      client.GET('/api/members/{id}/keys', {
        params: { path: { id: memberId } },
        headers: credentialHeaders({ token, memberId, memberKey: key }),
      }),
    );
    return true;
  } catch (e) {
    if (isDefinitive(e)) return false;
    throw e;
  }
}

@Injectable({ providedIn: 'root' })
export class MemberKeys {
  private readonly api = inject(GroupApi);
  private readonly devices = inject(DeviceGroups);

  /** Chiave di questo dispositivo per un membro del gruppo attivo, se c'è. */
  keyFor(memberId: string): string | null {
    return memberKeyOf(this.devices.active(), memberId);
  }

  /**
   * Registra la chiave di questo dispositivo per un membro. La chiave si salva come "in attesa" PRIMA della
   * richiesta: se il server la registra ma la risposta si perde, il tentativo successivo riusa la stessa (e
   * il server risponde che c'è già); alla prossima apertura la prova GroupSession con /api/me. Solo un no
   * definitivo la fa scartare. La richiesta non dichiara un membro: dopo una risposta persa il nome sarebbe
   * già protetto, e senza chiave verrebbe rifiutata all'ingresso.
   */
  private async register(group: Pick<SavedGroup, 'groupId' | 'token'>, memberId: string, label: string, linkKey?: string): Promise<void> {
    const saved = this.devices.groups().find((g) => g.groupId === group.groupId);
    const key = pendingKeyOf(saved, memberId) ?? generateMemberKey();
    this.devices.setMemberKey(group.groupId, memberId, key, 'pendingKeys');
    try {
      await unwrap(
        this.api.client.POST('/api/members/{id}/keys', {
          params: { path: { id: memberId }, header: { [NEW_MEMBER_KEY_HEADER]: key } },
          headers: { Authorization: `Bearer ${group.token}`, ...(linkKey ? { [MEMBER_KEY_HEADER]: linkKey } : {}) },
          body: { label: label.trim() || null, kind: 'device' },
        }),
      );
    } catch (e) {
      if (isDefinitive(e)) this.devices.setMemberKey(group.groupId, memberId, null, 'pendingKeys');
      throw e;
    }
    this.devices.setMemberKey(group.groupId, memberId, key);
    this.devices.setMemberKey(group.groupId, memberId, null, 'pendingKeys');
  }

  /** Protegge il nome scelto in "Chi sei?" su questo dispositivo: genera la chiave, la registra e la salva. */
  async protect(label: string): Promise<void> {
    const group = this.devices.active();
    if (!group?.memberId) throw new Error($localize`:@@core.group.chooseFirst:Prima scegli chi sei.`);
    await this.register(group, group.memberId, label);
  }

  /**
   * Il server accetta ancora questa chiave per il membro? false solo su un no esplicito (chiave azzerata o
   * dispositivo rimosso); se non si riesce a saperlo l'errore passa al chiamante.
   */
  accepts(group: Pick<SavedGroup, 'token'>, memberId: string, key: string): Promise<boolean> {
    return serverAccepts(this.api.client, group.token, memberId, key);
  }

  /** I membri del gruppo come li vede chi non dichiara un nome (serve subito dopo aver tolto la propria chiave). */
  membersAsGuest(group: Pick<SavedGroup, 'token'>): Promise<Member[]> {
    return unwrap(
      this.api.client.GET('/api/members', { params: { query: { includeArchived: true } }, headers: { Authorization: `Bearer ${group.token}` } }),
    );
  }

  /**
   * Link personale per un altro dispositivo: il link del gruppo con in coda il membro e una chiave monouso.
   * La chiave del link non è quella di questo dispositivo: chi apre il link ne registra una sua e il link
   * smette di valere. Non si salva da nessuna parte: esiste solo nel link mostrato.
   */
  async createPersonalLink(origin: string): Promise<string> {
    const group = this.devices.active();
    if (!group?.memberId) throw new Error($localize`:@@core.group.chooseFirst:Prima scegli chi sei.`);
    const linkKey = generateMemberKey();
    await unwrap(
      this.api.client.POST('/api/members/{id}/keys', {
        params: { path: { id: group.memberId }, header: { [NEW_MEMBER_KEY_HEADER]: linkKey } },
        body: { kind: 'link' },
      }),
    );
    return personalLinkUrl(origin, group.token, group.memberId, linkKey);
  }

  /**
   * Apertura di un link personale su questo dispositivo: con la chiave monouso del link registra una chiave
   * nuova, tutta di questo dispositivo, e la salva. Il token è esplicito: il gruppo può non essere ancora
   * quello attivo, e la richiesta non deve dichiarare un altro membro.
   */
  async redeem(group: Pick<SavedGroup, 'groupId' | 'token'>, link: PersonalLink, label = ''): Promise<void> {
    // Se la risposta si perde il link è già consumato: il nuovo tentativo passa perché riusa la stessa chiave.
    await this.register(group, link.memberId, label, link.key);
  }

  /** Dispositivi e link personali in sospeso del membro scelto (solo con la sua chiave). */
  list(memberId: string): Promise<MemberKey[]> {
    return unwrap(this.api.client.GET('/api/members/{id}/keys', { params: { path: { id: memberId } } }));
  }

  /** Toglie una chiave del membro; se è quella di questo dispositivo, la elimina anche da qui. */
  async remove(memberId: string, key: MemberKey): Promise<void> {
    const group = this.devices.active();
    await unwrap(this.api.client.DELETE('/api/members/{id}/keys/{keyId}', { params: { path: { id: memberId, keyId: key.id } } }));
    if (group && key.isCurrent) this.devices.setMemberKey(group.groupId, memberId, null);
  }
}
