import { Injectable, InjectionToken, inject } from '@angular/core';
import type { Schemas } from '../http/api';
import { OFFLINE_IDB } from './offline-store';

// Movimenti nuovi inseriti senza rete, in attesa di essere inviati al server ("da inviare"). Stanno in un
// database IndexedDB a parte (`pandacount-outbox`), non in quello dei dati sincronizzati: quelli si buttano e
// si riscaricano (link revocato, nuova sincronizzazione), questi no. Esistono SOLO su questo dispositivo finché
// non arrivano al server: si eliminano quando il server li ha ricevuti, quando l'utente li scarta o quando
// toglie il gruppo dal dispositivo (dopo un avviso). Nessuna eliminazione silenziosa.

export const OUTBOX_DB_NAME = 'pandacount-outbox';
const DB_VERSION = 1;
/** Un record per movimento da inviare. Chiave: id (UUID, è anche l'Idempotency-Key); indice `groupId`. */
const ITEMS = 'items';
const BY_GROUP = 'groupId';

export type PendingRequest = Schemas['EntryRequest'];

/** Perché un movimento non è stato inviato: serve una scelta dell'utente (correggere, confermare o scartare). */
export type PendingFailure =
  /** Il server ha rifiutato i dati (400, 404...): va corretto nel form. */
  | 'invalid'
  /** La valuta del gruppo è cambiata dopo che il movimento è stato scritto. */
  | 'currency'
  /** Il nome con cui è stato scritto è protetto e questo dispositivo non ne ha (più) la chiave. */
  | 'member'
  /** Il gruppo è stato archiviato: non si può più inviare. */
  | 'archived'
  /** Era già arrivato al server, poi qualcuno l'ha modificato: la correzione fatta qui non è stata applicata. */
  | 'conflict';

export interface PendingEntry {
  /** UUID generato dal dispositivo: chiave del record e `Idempotency-Key` di ogni invio. */
  id: string;
  groupId: string;
  /** Ordine di inserimento nel gruppo: si inviano in quest'ordine. */
  seq: number;
  createdAt: string;
  updatedAt: string;
  /** Chi l'ha scritto ("Chi sei?" in quel momento): l'invio dichiara questo membro, con la sua chiave se c'è. */
  memberId: string | null;
  /** Valuta del gruppo quando è stato scritto: se al momento dell'invio è un'altra, si chiede prima di inviare. */
  groupCurrency: string;
  request: PendingRequest;
  /** Nomi dei membri citati, come erano quando è stato scritto: per mostrarlo anche se nel frattempo cambiano. */
  names: Record<string, string>;
  status: 'pending' | 'failed';
  /** Almeno un invio è partito senza che si sia vista una risposta: il server potrebbe averlo già ricevuto. */
  sent: boolean;
  attempts: number;
  failure?: PendingFailure | null;
  /** Messaggio da mostrare per `failure` (quello del server, se c'è). */
  error?: string | null;
}

/** Sostituibile nei test: il canale con cui le schede si avvisano che la coda è cambiata. */
export const OUTBOX_CHANNEL = new InjectionToken<() => BroadcastChannel | null>('OUTBOX_CHANNEL', {
  providedIn: 'root',
  factory: () => () => (typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('pandacount-outbox')),
});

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

/** Ordine di invio: per gruppo, poi per inserimento. */
export function compareSeq(a: PendingEntry, b: PendingEntry): number {
  return a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Persistenza della coda in IndexedDB. A differenza di OfflineStore gli errori non si ingoiano: se il
 * dispositivo non riesce a salvare un movimento, chi lo sta scrivendo lo deve sapere (il form resta aperto).
 */
@Injectable({ providedIn: 'root' })
export class OutboxStore {
  // Stessa factory dei dati offline: nei test un solo fake-indexeddb per entrambi.
  private readonly idb = inject(OFFLINE_IDB);
  private db: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    const idb = this.idb;
    if (!idb) return Promise.reject(new Error('IndexedDB non disponibile'));
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(OUTBOX_DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ITEMS)) db.createObjectStore(ITEMS, { keyPath: 'id' }).createIndex(BY_GROUP, 'groupId');
      };
      request.onsuccess = () => {
        const db = request.result;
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

  /** Tutti i movimenti da inviare, di tutti i gruppi, nell'ordine di invio. */
  async all(): Promise<PendingEntry[]> {
    const db = await this.open();
    return (await result<PendingEntry[]>(db.transaction(ITEMS).objectStore(ITEMS).getAll())).sort(compareSeq);
  }

  async get(id: string): Promise<PendingEntry | null> {
    const db = await this.open();
    return (await result<PendingEntry | undefined>(db.transaction(ITEMS).objectStore(ITEMS).get(id))) ?? null;
  }

  /** Aggiunge un movimento in coda al suo gruppo (`seq` = ultimo + 1, nella stessa transazione). */
  async add(item: Omit<PendingEntry, 'seq'>): Promise<PendingEntry> {
    const db = await this.open();
    const tx = db.transaction(ITEMS, 'readwrite');
    const store = tx.objectStore(ITEMS);
    const existing = await result<PendingEntry[]>(store.index(BY_GROUP).getAll(item.groupId));
    const saved: PendingEntry = { ...item, seq: existing.reduce((max, e) => Math.max(max, e.seq), 0) + 1 };
    store.put(saved);
    await done(tx);
    return saved;
  }

  /**
   * Cambia un movimento già in coda, letto e riscritto nella stessa transazione. `change` può rinunciare
   * restituendo null. null anche se il movimento non c'è più (inviato o scartato, anche da un'altra scheda).
   */
  async update(id: string, change: (item: PendingEntry) => PendingEntry | null): Promise<PendingEntry | null> {
    const db = await this.open();
    const tx = db.transaction(ITEMS, 'readwrite');
    const store = tx.objectStore(ITEMS);
    const current = await result<PendingEntry | undefined>(store.get(id));
    const next = current ? change(current) : null;
    if (next) store.put({ ...next, id: current!.id, groupId: current!.groupId, seq: current!.seq });
    await done(tx);
    return next;
  }

  /** Toglie un movimento dalla coda; con `ifUpdatedAt`, solo se nel frattempo non è stato modificato. */
  async delete(id: string, ifUpdatedAt?: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(ITEMS, 'readwrite');
    const store = tx.objectStore(ITEMS);
    if (ifUpdatedAt === undefined) store.delete(id);
    else if ((await result<PendingEntry | undefined>(store.get(id)))?.updatedAt === ifUpdatedAt) store.delete(id);
    await done(tx);
  }

  /** Elimina tutti i movimenti da inviare del gruppo (gruppo tolto dal dispositivo, dopo l'avviso). */
  async clearGroup(groupId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(ITEMS, 'readwrite');
    const store = tx.objectStore(ITEMS);
    const keys = await result<IDBValidKey[]>(store.index(BY_GROUP).getAllKeys(groupId));
    for (const key of keys) store.delete(key);
    await done(tx);
  }
}
