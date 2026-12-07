import { Injectable, InjectionToken, inject } from '@angular/core';
import type { AuditEvent, Balance, Entry, Me, Member, Settlement } from '../http/api';

// Dati dell'ultima sincronizzazione, consultabili senza rete. Stanno in IndexedDB, separati per gruppo
// (groupId), e li scrive solo l'app: il service worker non mette in cache le risposte di /api.
// Si eliminano con "Rimuovi dal dispositivo" e quando il link risulta revocato (vedi DeviceGroups e
// GroupSession). Ogni operazione è "best effort": se IndexedDB manca o fallisce (navigazione privata,
// spazio finito) l'app funziona lo stesso, solo senza dati offline.

export const OFFLINE_DB_NAME = 'pandacount-offline';
const DB_VERSION = 1;
/** Un record per gruppo: tutto tranne i movimenti. Chiave: groupId. */
const GROUPS = 'groups';
/** Un record per movimento. Chiave: [groupId, id]; indice `groupId` per leggerli o eliminarli insieme. */
const ENTRIES = 'entries';
const BY_GROUP = 'groupId';

/** Dati di un gruppo senza i movimenti. */
export interface SavedGroupData {
  groupId: string;
  /** Data e ora (ISO) dell'ultima sincronizzazione completa. */
  syncedAt: string;
  me: Me;
  members: Member[];
  balances: Balance[];
  settlements: Settlement[];
  /** Attività più recenti, dalla più nuova (come /api/audit). */
  audit: AuditEvent[];
}

export interface GroupSnapshot extends SavedGroupData {
  /** Tutti i movimenti, anche quelli eliminati. */
  entries: Entry[];
}

interface EntryRecord {
  groupId: string;
  id: string;
  entry: Entry;
}

/** Sostituibile nei test (fake-indexeddb); null se il browser non ha IndexedDB. */
export const OFFLINE_IDB = new InjectionToken<IDBFactory | null>('OFFLINE_IDB', {
  providedIn: 'root',
  factory: () => (typeof indexedDB === 'undefined' ? null : indexedDB),
});

/** Stesso ordine dell'elenco del server: data, poi creazione (più recenti prima), poi id. */
export function compareEntries(a: Entry, b: Entry): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const ca = Date.parse(a.createdAt);
  const cb = Date.parse(b.createdAt);
  if (ca !== cb) return cb - ca;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB'));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB'));
  });
}

@Injectable({ providedIn: 'root' })
export class OfflineStore {
  private readonly idb = inject(OFFLINE_IDB);
  private db: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    const idb = this.idb;
    if (!idb) return Promise.reject(new Error('IndexedDB non disponibile'));
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(OFFLINE_DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(GROUPS)) db.createObjectStore(GROUPS, { keyPath: 'groupId' });
        if (!db.objectStoreNames.contains(ENTRIES)) {
          db.createObjectStore(ENTRIES, { keyPath: ['groupId', 'id'] }).createIndex(BY_GROUP, 'groupId');
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // Un'altra scheda con una versione più nuova dell'app vuole aggiornare lo schema: si lascia fare.
        db.onversionchange = () => {
          db.close();
          this.db = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB bloccato'));
    }).catch((e: unknown) => {
      this.db = null;
      throw e;
    });
    return this.db;
  }

  /**
   * Sostituisce in una sola transazione tutti i dati salvati del gruppo: o cambia tutto o non cambia nulla,
   * così i saldi e i movimenti mostrati offline sono sempre quelli della stessa sincronizzazione.
   */
  async save(snapshot: GroupSnapshot): Promise<boolean> {
    try {
      const db = await this.open();
      const tx = db.transaction([GROUPS, ENTRIES], 'readwrite');
      const { entries, ...group } = snapshot;
      const store = tx.objectStore(ENTRIES);
      await deleteGroupEntries(store, snapshot.groupId);
      for (const entry of entries) store.put({ groupId: snapshot.groupId, id: entry.id, entry } satisfies EntryRecord);
      tx.objectStore(GROUPS).put(group satisfies SavedGroupData);
      await done(tx);
      return true;
    } catch {
      return false;
    }
  }

  /** Dati del gruppo (senza movimenti), o null se non è mai stato sincronizzato su questo dispositivo. */
  async group(groupId: string): Promise<SavedGroupData | null> {
    try {
      const db = await this.open();
      return (await result<SavedGroupData | undefined>(db.transaction(GROUPS).objectStore(GROUPS).get(groupId))) ?? null;
    } catch {
      return null;
    }
  }

  /** Tutti i movimenti salvati del gruppo, nell'ordine dell'elenco. */
  async entries(groupId: string): Promise<Entry[]> {
    try {
      const db = await this.open();
      const records = await result<EntryRecord[]>(db.transaction(ENTRIES).objectStore(ENTRIES).index(BY_GROUP).getAll(groupId));
      return records.map((r) => r.entry).sort(compareEntries);
    } catch {
      return [];
    }
  }

  async entry(groupId: string, id: string): Promise<Entry | null> {
    try {
      const db = await this.open();
      const record = await result<EntryRecord | undefined>(db.transaction(ENTRIES).objectStore(ENTRIES).get([groupId, id]));
      return record?.entry ?? null;
    } catch {
      return null;
    }
  }

  /** Elimina dal dispositivo tutti i dati del gruppo. */
  async clear(groupId: string): Promise<void> {
    try {
      const db = await this.open();
      const tx = db.transaction([GROUPS, ENTRIES], 'readwrite');
      tx.objectStore(GROUPS).delete(groupId);
      await deleteGroupEntries(tx.objectStore(ENTRIES), groupId);
      await done(tx);
    } catch {
      // Niente da eliminare o IndexedDB non disponibile.
    }
  }

  /** Elimina i dati dei gruppi che non sono (più) tra quelli indicati: rete di sicurezza all'avvio. */
  async prune(keepGroupIds: readonly string[]): Promise<void> {
    try {
      const db = await this.open();
      const keep = new Set(keepGroupIds);
      const tx = db.transaction([GROUPS, ENTRIES], 'readwrite');
      const groups = tx.objectStore(GROUPS);
      const entries = tx.objectStore(ENTRIES);
      const saved = await result<IDBValidKey[]>(groups.getAllKeys());
      const orphans = new Set<string>();
      for (const key of saved) if (typeof key === 'string' && !keep.has(key)) orphans.add(key);
      // Anche movimenti rimasti senza il record del gruppo (scrittura interrotta da una versione precedente).
      await new Promise<void>((resolve, reject) => {
        const cursor = entries.index(BY_GROUP).openKeyCursor(null, 'nextunique');
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) return resolve();
          if (typeof c.key === 'string' && !keep.has(c.key)) orphans.add(c.key);
          c.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('IndexedDB'));
      });
      for (const groupId of orphans) {
        groups.delete(groupId);
        await deleteGroupEntries(entries, groupId);
      }
      await done(tx);
    } catch {
      // Best effort.
    }
  }
}

/**
 * Elimina i movimenti del gruppo. Le chiavi si leggono prima di eliminare (e prima di eventuali scritture
 * nella stessa transazione): così non si toccano i movimenti aggiunti subito dopo.
 */
async function deleteGroupEntries(store: IDBObjectStore, groupId: string): Promise<void> {
  const keys = await result<IDBValidKey[]>(store.index(BY_GROUP).getAllKeys(groupId));
  for (const key of keys) store.delete(key);
}
