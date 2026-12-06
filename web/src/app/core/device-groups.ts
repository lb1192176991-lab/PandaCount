import { Injectable, computed, inject, signal } from '@angular/core';
import { OfflineStore } from './offline-store';

// Gruppi salvati su questo dispositivo. Il token di un gruppo vive SOLO in localStorage (mai in URL
// dopo il primo caricamento, mai nei log). Il token di amministrazione non passa mai da qui.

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
      ? parsed.filter(isSavedGroup).map((g) => ({ ...g, isArchived: !!g.isArchived, whoChosen: !!g.whoChosen }))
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

  activate(groupId: string): void {
    this.activeIdSig.set(groupId);
    this.storage.setItem(ACTIVE_KEY, groupId);
  }

  /** Toglie il gruppo dal dispositivo, compresi i dati salvati per l'uso offline (IndexedDB). */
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

/** Fragment di un link di gruppo: token plausibile, oppure null se il fragment c'era ma non è un token. */
export interface LinkFragment {
  token: string | null;
}

/**
 * Legge il token dal fragment del link (/g#<token>) e lo toglie subito dalla barra degli indirizzi
 * con history.replaceState. Si chiama all'avvio (prima del router) e a ogni navigazione o hashchange
 * (link incollato nella stessa scheda). Migra anche il token della pagina segnaposto.
 * Restituisce null se l'URL non è un link di gruppo.
 */
export function consumeLinkToken(loc: Pick<Location, 'pathname' | 'hash'>, history: Pick<History, 'replaceState'>, storage: Storage): LinkFragment | null {
  const legacy = storage.getItem(LEGACY_TOKEN_KEY);
  if (legacy !== null) storage.removeItem(LEGACY_TOKEN_KEY);

  const isLinkPath = /^\/g\/?$/i.test(loc.pathname);
  if (isLinkPath && loc.hash.length > 1) {
    const token = loc.hash.slice(1).trim();
    // Il fragment sparisce dalla cronologia: resta /g, la pagina che completa l'ingresso.
    history.replaceState(null, '', '/g');
    return { token: isPlausibleToken(token) ? token : null };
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
 * Safari): l'URL intero (https://host/g#<token>, anche senza schema) o il solo token.
 * Restituisce null se il testo è vuoto, { token: null } se non è un link di gruppo valido.
 */
export function parsePastedLink(text: string): LinkFragment | null {
  const t = text.trim();
  if (!t) return null;
  const hash = t.lastIndexOf('#');
  if (hash < 0) return { token: isPlausibleToken(t) ? t : null };
  const before = t.slice(0, hash);
  const token = t.slice(hash + 1).trim();
  // Prima del # deve esserci il percorso /g (con o senza host): "…/g#<token>" o "/g/#<token>".
  const isLink = /(^|\/)g\/?$/i.test(before.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''));
  return { token: isLink && isPlausibleToken(token) ? token : null };
}

/** Token base64url (il server genera 43 caratteri); scarta valori evidentemente sbagliati. */
export function isPlausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(token);
}
