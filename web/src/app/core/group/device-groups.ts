import { Injectable, computed, inject, signal } from '@angular/core';
import { isMemberId, isMemberKey } from './link';
import { OfflineStore } from '../offline/offline-store';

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
  /**
   * Il server ha rifiutato il nome scelto (403 "nome protetto"): "Chi sei?" spiega perché finché non si
   * sceglie di nuovo. Sta qui e non in memoria perché l'avviso resti anche se l'app viene ricaricata.
   */
  rejected?: RejectedName;
}

/** Nome rifiutato dal server a questo dispositivo, con o senza una chiave (protezione azzerata o altrui). */
export interface RejectedName {
  name: string;
  hadKey: boolean;
}

function cleanRejected(v: unknown): RejectedName | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  return typeof r['name'] === 'string' && typeof r['hadKey'] === 'boolean' ? { name: r['name'], hadKey: r['hadKey'] } : undefined;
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
          const { memberKeys, rejected, ...rest } = g;
          const keys = cleanMemberKeys(memberKeys);
          const why = cleanRejected(rejected);
          return {
            ...rest,
            isArchived: !!g.isArchived,
            whoChosen: !!g.whoChosen,
            ...(keys ? { memberKeys: keys } : {}),
            ...(why ? { rejected: why } : {}),
          };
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
