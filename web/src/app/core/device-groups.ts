import { Injectable, computed, inject, signal } from '@angular/core';
import { OfflineStore } from './offline-store';

// Gruppi salvati su questo dispositivo. Il token di un gruppo vive SOLO in localStorage (mai in URL
// dopo il primo caricamento, mai nei log). Il token di amministrazione non passa mai da qui.
// Accanto al token, con lo stesso livello di fiducia, stanno le chiavi dei nomi protetti su questo
// dispositivo: viaggiano solo in un header e si eliminano con il gruppo.

export interface SavedGroup {
  groupId: string;
  token: string;
  name: string;
  isArchived: boolean;
  /** Membro scelto in "Chi sei?" (null = sta solo guardando o non ancora scelto). */
  memberId: string | null;
  /** true dopo che l'utente ha risposto a "Chi sei?" (anche con "Sto solo guardando"). */
  whoChosen: boolean;
  /** Il server ha risposto 401 con questo token (link revocato o non valido). */
  invalid?: boolean;
  /**
   * Chiavi dei nomi protetti su questo dispositivo, per id del membro. Restano anche se si passa a
   * "Sto solo guardando": senza, il proprio nome non si potrebbe più riprendere da qui.
   */
  memberKeys?: Record<string, string>;
  /**
   * Chiavi mandate al server di cui non si è ancora vista la risposta, per id del membro. Si salvano PRIMA
   * della richiesta: se la risposta si perde, il nome non resta protetto da una chiave che nessuno ha.
   * Al tentativo successivo, o alla prossima apertura, si riusano (vedi member-keys.ts).
   */
  pendingKeys?: Record<string, string>;
}

/** Chiave di questo dispositivo per il membro scelto nel gruppo, se c'è. */
export function memberKeyOf(
  group: (Pick<SavedGroup, 'memberKeys'> & { memberId?: string | null }) | null | undefined,
  memberId: string | null | undefined = group?.memberId,
): string | null {
  return (memberId && group?.memberKeys?.[memberId.toLowerCase()]) || null;
}

/** Tiene solo le voci plausibili (id → chiave) di quanto letto da localStorage. */
function cleanMemberKeys(v: unknown): Record<string, string> | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const keys: Record<string, string> = {};
  for (const [id, key] of Object.entries(v)) {
    if (isMemberId(id) && typeof key === 'string' && isMemberKey(key)) keys[id.toLowerCase()] = key;
  }
  return Object.keys(keys).length ? keys : undefined;
}

export const GROUPS_KEY = 'pandacount.groups';
export const ACTIVE_KEY = 'pandacount.activeGroup';
/** Chiave usata dalla pagina segnaposto prima del frontend Angular: migrata e rimossa. */
export const LEGACY_TOKEN_KEY = 'pandacount.token';

function isSavedGroup(v: unknown): v is SavedGroup {
  if (typeof v !== 'object' || v === null) return false;
  const g = v as Record<string, unknown>;
  return (
    typeof g['groupId'] === 'string' &&
    typeof g['token'] === 'string' &&
    typeof g['name'] === 'string' &&
    (g['memberId'] === null || typeof g['memberId'] === 'string')
  );
}

export function readGroups(storage: Storage): SavedGroup[] {
  try {
    const raw = storage.getItem(GROUPS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter(isSavedGroup).map((g) => {
          const { memberKeys, ...rest } = g;
          const keys = cleanMemberKeys(memberKeys);
          return { ...rest, isArchived: !!g.isArchived, whoChosen: !!g.whoChosen, ...(keys ? { memberKeys: keys } : {}) };
        })
      : [];
  } catch {
    return [];
  }
}

@Injectable({ providedIn: 'root' })
export class DeviceGroups {
  private readonly storage: Storage = localStorage;
  private readonly offline = inject(OfflineStore);
  private readonly groupsSig = signal<SavedGroup[]>(readGroups(this.storage));
  private readonly activeIdSig = signal<string | null>(this.storage.getItem(ACTIVE_KEY));

  readonly groups = this.groupsSig.asReadonly();
  readonly active = computed(() => {
    const groups = this.groupsSig();
    return groups.find((g) => g.groupId === this.activeIdSig()) ?? null;
  });

  constructor() {
    // Altre schede dello stesso browser possono aggiungere, aggiornare o togliere gruppi: l'evento
    // storage riallinea i signal di questa scheda (il gruppo attivo resta quello scelto qui).
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.storageArea === this.storage && (e.key === GROUPS_KEY || e.key === null)) this.reload();
      });
    }
  }

  /** Rilegge i gruppi da localStorage (scritti anche da altre schede). */
  reload(): void {
    this.groupsSig.set(readGroups(this.storage));
  }

  /** Aggiunge o aggiorna un gruppo (stesso id: nuovo token dopo una rotazione) e lo rende attivo. */
  save(group: Pick<SavedGroup, 'groupId' | 'token' | 'name' | 'isArchived'>): SavedGroup {
    let saved!: SavedGroup;
    this.mutate((groups) => {
      const existing = groups.find((g) => g.groupId === group.groupId);
      saved = existing ? { ...existing, ...group, invalid: false } : { ...group, memberId: null, whoChosen: false };
      return [saved, ...groups.filter((g) => g.groupId !== group.groupId)];
    });
    this.activate(group.groupId);
    return saved;
  }

  update(groupId: string, patch: Partial<Omit<SavedGroup, 'groupId' | 'token'>>): void {
    this.mutate((groups) => groups.map((g) => (g.groupId === groupId ? { ...g, ...patch } : g)));
  }

  /**
   * Salva (o, con null, elimina) la chiave di questo dispositivo per un membro del gruppo; con
   * `field: 'pendingKeys'`, la chiave in attesa della risposta del server.
   */
  setMemberKey(groupId: string, memberId: string, key: string | null, field: 'memberKeys' | 'pendingKeys' = 'memberKeys'): void {
    this.mutate((groups) =>
      groups.map((g) => {
        if (g.groupId !== groupId) return g;
        const keys = { ...(g[field] ?? {}) };
        if (key) keys[memberId.toLowerCase()] = key;
        else delete keys[memberId.toLowerCase()];
        // undefined non finisce nel JSON salvato: senza chiavi il campo sparisce.
        return { ...g, [field]: Object.keys(keys).length ? keys : undefined };
      }),
    );
  }

  activate(groupId: string): void {
    this.activeIdSig.set(groupId);
    this.storage.setItem(ACTIVE_KEY, groupId);
  }

  /**
   * Toglie il gruppo dal dispositivo: token, scelta "Chi sei?", chiavi dei nomi protetti e dati salvati
   * per l'uso offline (IndexedDB).
   */
  remove(groupId: string): void {
    void this.offline.clear(groupId);
    const rest = this.mutate((groups) => groups.filter((g) => g.groupId !== groupId));
    if (this.activeIdSig() === groupId) {
      const next = rest.find((g) => !g.invalid) ?? rest[0] ?? null;
      if (next) this.activate(next.groupId);
      else {
        this.activeIdSig.set(null);
        this.storage.removeItem(ACTIVE_KEY);
      }
    }
  }

  /**
   * Modifica la lista partendo da quella attualmente in localStorage, non dalla copia in memoria:
   * un'altra scheda può aver salvato un gruppo nel frattempo e non va sovrascritto.
   */
  private mutate(change: (groups: SavedGroup[]) => SavedGroup[]): SavedGroup[] {
    const groups = change(readGroups(this.storage));
    this.storage.setItem(GROUPS_KEY, JSON.stringify(groups));
    this.groupsSig.set(groups);
    return groups;
  }
}

/** Coda di un link personale: il membro e la chiave monouso che fa registrare la chiave di questo dispositivo. */
export interface PersonalLink {
  memberId: string;
  key: string;
}

/**
 * Fragment di un link di gruppo: token plausibile, oppure null se il fragment c'era ma non è un link valido.
 * Un link personale ha in coda membro e chiave: `<token>.<memberId>.<chiave>`.
 */
export interface LinkFragment {
  token: string | null;
  personal?: PersonalLink;
}

/**
 * Legge il fragment di un link: `<token>` (link del gruppo) oppure `<token>.<memberId>.<chiave>` (link
 * personale). Il punto non compare né nel token né nella chiave (base64url) né nell'id (UUID): il formato
 * non è ambiguo, e una versione vecchia dell'app rifiuta il link personale invece di leggerlo male.
 */
export function parseLinkFragment(fragment: string): LinkFragment {
  const parts = fragment.trim().split('.');
  if (parts.length === 1) return { token: isPlausibleToken(parts[0]) ? parts[0] : null };
  const [token, memberId, key] = parts;
  if (parts.length !== 3 || !isPlausibleToken(token) || !isMemberId(memberId) || !isMemberKey(key)) return { token: null };
  return { token, personal: { memberId: memberId.toLowerCase(), key } };
}

/** Link personale completo: il link del gruppo con in coda il membro e la chiave monouso. */
export function personalLinkUrl(origin: string, token: string, memberId: string, key: string): string {
  return `${origin}/g#${token}.${memberId}.${key}`;
}

/** Id di un membro (UUID). */
export function isMemberId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Chiave di un membro: 32 byte casuali in base64url senza padding, 43 caratteri. */
export function isMemberKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(key);
}

/**
 * Legge il token dal fragment del link (/g#<token>, o il link personale /g#<token>.<membro>.<chiave>) e lo
 * toglie subito dalla barra degli indirizzi
 * con history.replaceState. Si chiama all'avvio (prima del router) e a ogni navigazione o hashchange
 * (link incollato nella stessa scheda). Migra anche il token della pagina segnaposto.
 * Restituisce null se l'URL non è un link di gruppo.
 */
export function consumeLinkToken(loc: Pick<Location, 'pathname' | 'hash'>, history: Pick<History, 'replaceState'>, storage: Storage): LinkFragment | null {
  const legacy = storage.getItem(LEGACY_TOKEN_KEY);
  if (legacy !== null) storage.removeItem(LEGACY_TOKEN_KEY);

  const isLinkPath = /^\/g\/?$/i.test(loc.pathname);
  if (isLinkPath && loc.hash.length > 1) {
    const fragment = loc.hash.slice(1);
    // Il fragment sparisce dalla cronologia: resta /g, la pagina che completa l'ingresso.
    history.replaceState(null, '', '/g');
    return parseLinkFragment(fragment);
  }
  if (legacy && isPlausibleToken(legacy)) {
    history.replaceState(null, '', '/g');
    return { token: legacy };
  }
  return null;
}

/**
 * Consuma il fragment a ogni hashchange (link /g#<token> incollato nella scheda già aperta su /g:
 * il browser non ricarica la pagina) e quando lo chiede il chiamante (fine di una navigazione).
 * Restituisce la funzione di controllo, da chiamare anche dopo ogni navigazione del router.
 */
export function watchLinkFragments(
  target: Pick<EventTarget, 'addEventListener'>,
  loc: Pick<Location, 'pathname' | 'hash'>,
  history: Pick<History, 'replaceState'>,
  storage: Storage,
  onLink: (link: LinkFragment) => void,
): () => void {
  const check = () => {
    const link = consumeLinkToken(loc, history, storage);
    if (link) onLink(link);
  };
  target.addEventListener('hashchange', check);
  return check;
}

/**
 * Link incollato a mano (pagina di benvenuto, utile nella PWA installata su iOS che non vede lo storage di
 * Safari): l'URL intero (https://host/g#<token>, anche senza schema) o il solo token. Vale anche per il
 * link personale (in coda al token: membro e chiave).
 * Restituisce null se il testo è vuoto, { token: null } se non è un link di gruppo valido.
 */
export function parsePastedLink(text: string): LinkFragment | null {
  const t = text.trim();
  if (!t) return null;
  const hash = t.lastIndexOf('#');
  if (hash < 0) return parseLinkFragment(t);
  const before = t.slice(0, hash);
  const fragment = t.slice(hash + 1);
  // Prima del # deve esserci il percorso /g (con o senza host): "…/g#<token>" o "/g/#<token>".
  const isLink = /(^|\/)g\/?$/i.test(before.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''));
  return isLink ? parseLinkFragment(fragment) : { token: null };
}

/** Token base64url (il server genera 43 caratteri); scarta valori evidentemente sbagliati. */
export function isPlausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(token);
}
