import { Injectable, computed, signal } from '@angular/core';

// Gruppi salvati su questo dispositivo. Il token di un gruppo vive SOLO in localStorage (mai in URL
// dopo il primo caricamento, mai nei log). Il token di amministrazione non passa mai da qui.

export interface SavedGroup {
  groupId: string;
  token: string;
  name: string;
  isArchived: boolean;
  /** Membro scelto in "Chi sei?" (null = solo guardo o non ancora scelto). */
  memberId: string | null;
  /** true dopo che l'utente ha risposto a "Chi sei?" (anche con "solo guardo"). */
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
  private readonly groupsSig = signal<SavedGroup[]>(readGroups(this.storage));
  private readonly activeIdSig = signal<string | null>(this.storage.getItem(ACTIVE_KEY));

  readonly groups = this.groupsSig.asReadonly();
  readonly active = computed(() => {
    const groups = this.groupsSig();
    return groups.find((g) => g.groupId === this.activeIdSig()) ?? null;
  });

  /** Aggiunge o aggiorna un gruppo (stesso id: nuovo token dopo una rotazione) e lo rende attivo. */
  save(group: Pick<SavedGroup, 'groupId' | 'token' | 'name' | 'isArchived'>): SavedGroup {
    const existing = this.groupsSig().find((g) => g.groupId === group.groupId);
    const saved: SavedGroup = existing
      ? { ...existing, ...group, invalid: false }
      : { ...group, memberId: null, whoChosen: false };
    this.write([saved, ...this.groupsSig().filter((g) => g.groupId !== group.groupId)]);
    this.activate(group.groupId);
    return saved;
  }

  update(groupId: string, patch: Partial<Omit<SavedGroup, 'groupId' | 'token'>>): void {
    this.write(this.groupsSig().map((g) => (g.groupId === groupId ? { ...g, ...patch } : g)));
  }

  activate(groupId: string): void {
    this.activeIdSig.set(groupId);
    this.storage.setItem(ACTIVE_KEY, groupId);
  }

  remove(groupId: string): void {
    const rest = this.groupsSig().filter((g) => g.groupId !== groupId);
    this.write(rest);
    if (this.activeIdSig() === groupId) {
      const next = rest.find((g) => !g.invalid) ?? rest[0] ?? null;
      if (next) this.activate(next.groupId);
      else {
        this.activeIdSig.set(null);
        this.storage.removeItem(ACTIVE_KEY);
      }
    }
  }

  private write(groups: SavedGroup[]): void {
    this.groupsSig.set(groups);
    this.storage.setItem(GROUPS_KEY, JSON.stringify(groups));
  }
}

/**
 * Legge il token dal fragment del link (/g#<token>) e lo toglie subito dalla barra degli indirizzi
 * con history.replaceState, prima che parta il router. Migra anche il token della pagina segnaposto.
 * Restituisce il token, o null se l'URL non è un link di gruppo.
 */
export function consumeLinkToken(loc: Pick<Location, 'pathname' | 'hash'>, history: Pick<History, 'replaceState'>, storage: Storage): string | null {
  const legacy = storage.getItem(LEGACY_TOKEN_KEY);
  if (legacy !== null) storage.removeItem(LEGACY_TOKEN_KEY);

  const isLinkPath = /^\/g\/?$/i.test(loc.pathname);
  if (isLinkPath && loc.hash.length > 1) {
    const token = loc.hash.slice(1).trim();
    // Il fragment sparisce dalla cronologia: resta /g, la pagina che completa l'ingresso.
    history.replaceState(null, '', '/g');
    return isPlausibleToken(token) ? token : null;
  }
  if (legacy && isPlausibleToken(legacy)) {
    history.replaceState(null, '', '/g');
    return legacy;
  }
  return null;
}

/** Token base64url (il server genera 43 caratteri); scarta valori evidentemente sbagliati. */
export function isPlausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(token);
}
