import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { type AuditEvent, type Entry, GroupApi, MEMBER_HEADER, MEMBER_KEY_HEADER, unwrap } from './api';
import { DeviceGroups, type SavedGroup, memberKeyOf } from './device-groups';
import { OfflineStore } from './offline-store';
import { GroupSession } from './session';

/** Massimo di pageSize accettato dal server (EntryService.MaxPageSize). */
const PAGE_SIZE = 500;
/** Limite di sicurezza: 40 pagine da 500 = 20.000 movimenti per gruppo. */
const MAX_PAGES = 40;
/** Attività salvate per l'uso offline: le ultime 500 (una pagina). */
const AUDIT_EVENTS = 500;
/** Più modifiche ravvicinate (es. un'importazione) fanno una sola sincronizzazione. */
const DELAY_MS = 600;

/** Unisce le pagine senza duplicati: tra una pagina e l'altra l'elenco può spostarsi. */
export function appendPage(all: Entry[], page: readonly Entry[]): Entry[] {
  const seen = new Set(all.map((e) => e.id));
  for (const e of page) if (!seen.has(e.id)) all.push(e);
  return all;
}

/**
 * Sincronizzazione per l'uso offline: dopo ogni caricamento e ogni modifica scarica tutto il gruppo attivo
 * (membri, saldi, rimborsi suggeriti, tutti i movimenti, ultime attività) e lo salva in IndexedDB in un
 * colpo solo. Solo lettura: non ci sono modifiche in coda da inviare.
 */
@Injectable({ providedIn: 'root' })
export class OfflineSync {
  private readonly session = inject(GroupSession);
  private readonly devices = inject(DeviceGroups);
  private readonly api = inject(GroupApi);
  private readonly store = inject(OfflineStore);

  /** Ultima sincronizzazione del gruppo attivo (ISO), null se non ci sono dati sul dispositivo. */
  readonly syncedAt = signal<string | null>(null);

  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private again = false;
  private persistAsked = false;

  constructor() {
    effect(() => {
      const groupId = this.session.group()?.groupId ?? null;
      untracked(() => void this.readSyncedAt(groupId));
    });
    effect(() => {
      this.session.group();
      this.session.version();
      const ready = this.session.loadState() === 'loaded' && !this.session.offline();
      untracked(() => {
        clearTimeout(this.timer);
        if (ready) this.timer = setTimeout(() => void this.run(), DELAY_MS);
      });
    });
  }

  private async readSyncedAt(groupId: string | null): Promise<void> {
    this.syncedAt.set(null);
    if (!groupId) return;
    const saved = await this.store.group(groupId);
    if (saved && this.session.group()?.groupId === groupId && !this.syncedAt()) this.syncedAt.set(saved.syncedAt);
  }

  /** Scarica e salva il gruppo attivo. Gli errori non si mostrano: restano i dati della volta prima. */
  async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    const group = this.session.group();
    if (!group || group.invalid) return;
    this.running = true;
    try {
      const snapshot = await this.download(group);
      // Nel frattempo il gruppo può essere stato tolto dal dispositivo o il link revocato: non si riscrive.
      const still = this.devices.groups().find((g) => g.groupId === group.groupId);
      if (!still || still.invalid || still.token !== group.token) return;
      const syncedAt = new Date().toISOString();
      if (!(await this.store.save({ groupId: group.groupId, syncedAt, ...snapshot }))) return;
      if (this.session.group()?.groupId === group.groupId) this.syncedAt.set(syncedAt);
      this.askPersistence();
    } catch {
      // Rete caduta a metà, limite di richieste, ecc.: si riprova alla prossima occasione.
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        void this.run();
      }
    }
  }

  private async download(group: SavedGroup) {
    // Token esplicito: se durante lo scaricamento si passa a un altro gruppo, le richieste restano di questo.
    const headers: Record<string, string> = { Authorization: `Bearer ${group.token}` };
    if (group.memberId) {
      headers[MEMBER_HEADER] = group.memberId;
      const key = memberKeyOf(group);
      if (key) headers[MEMBER_KEY_HEADER] = key;
    }
    const c = this.api.client;

    const [me, members, balances, settlements, audit] = await Promise.all([
      unwrap(c.GET('/api/me', { headers })),
      unwrap(c.GET('/api/members', { headers, params: { query: { includeArchived: true } } })),
      unwrap(c.GET('/api/balances', { headers })).then((b) => b.balances),
      unwrap(c.GET('/api/settlements', { headers })),
      unwrap(c.GET('/api/audit', { headers, params: { query: { page: 1, pageSize: AUDIT_EVENTS } } })).then((r): AuditEvent[] => r.items),
    ]);

    const entries: Entry[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await unwrap(c.GET('/api/entries', { headers, params: { query: { includeDeleted: true, page, pageSize: PAGE_SIZE } } }));
      appendPage(entries, result.items);
      if (!result.items.length || page * PAGE_SIZE >= result.totalCount) break;
    }
    return { me, members, balances, settlements, audit, entries };
  }

  /** Chiede al browser di non svuotare i dati quando lo spazio scarseggia (può rifiutare: non cambia nulla). */
  private askPersistence(): void {
    if (this.persistAsked) return;
    this.persistAsked = true;
    try {
      void navigator.storage?.persist?.().catch(() => undefined);
    } catch {
      // API non disponibile.
    }
  }
}
