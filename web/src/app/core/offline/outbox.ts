import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { GroupApi, credentialHeaders } from '../http/api';
import { Connectivity } from '../http/connectivity';
import { plural } from '../domain/format';
import { DeviceGroups, type SavedGroup, memberKeyOf } from '../group/device-groups';
import { GroupSession } from '../group/session';
import { Toasts } from '../ui/ui';
import { type SendDeps, callResult, sendQueue } from './outbox-send';
import { OUTBOX_CHANNEL, OutboxStore, type PendingEntry, type PendingRequest } from './outbox-store';
import { newPendingId } from './pending-entry';

/** Attesa dopo un errore del server: raddoppia a ogni tentativo fallito, da 5 secondi a 5 minuti. */
const BACKOFF_MIN_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** Un'altra scheda sta già inviando: si riguarda tra poco. */
const LOCKED_RETRY_MS = 3_000;
const LOCK_NAME = 'pandacount-outbox';

/** Dati di un movimento scritto nel form, da mettere in coda o da sostituire a quelli in coda. */
export interface PendingInput {
  memberId: string | null;
  groupCurrency: string;
  request: PendingRequest;
  names: Record<string, string>;
}

/**
 * Movimenti nuovi scritti senza rete ("da inviare"): la coda per gruppo in IndexedDB (OutboxStore) e il suo
 * invio. Si invia da soli all'avvio, quando torna la rete, quando la scheda torna visibile, dopo ogni
 * inserimento o correzione, e dopo un'attesa crescente se il server non risponde bene. Con più schede aperte
 * invia una sola alla volta (Web Locks, dove c'è) e le altre si aggiornano con un BroadcastChannel.
 * Non usa la Background Sync API: il service worker di Angular non gestisce l'evento `sync` e iOS non lo ha;
 * a app chiusa non parte nulla, si invia alla prossima apertura.
 */
@Injectable({ providedIn: 'root' })
export class Outbox {
  private readonly store = inject(OutboxStore);
  private readonly devices = inject(DeviceGroups);
  private readonly api = inject(GroupApi);
  private readonly connectivity = inject(Connectivity);
  private readonly session = inject(GroupSession);
  private readonly toasts = inject(Toasts);
  private readonly channel = inject(OUTBOX_CHANNEL)();

  /** Tutti i movimenti da inviare, di tutti i gruppi, nell'ordine di invio. */
  readonly items = signal<PendingEntry[]>([]);
  /** Quelli del gruppo attivo. */
  readonly active = computed(() => {
    const groupId = this.devices.active()?.groupId;
    return this.items().filter((i) => i.groupId === groupId);
  });
  /** Un invio è in corso. */
  readonly sending = signal(false);

  private running = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private backoff = 0;

  constructor() {
    this.channel?.addEventListener('message', (e: MessageEvent<{ sent?: string[] }>) => {
      void this.reload();
      if (e.data?.sent?.includes(this.devices.active()?.groupId ?? '')) this.session.changed();
    });
    const visible = () => {
      if (document.visibilityState === 'visible') void this.flush();
    };
    document.addEventListener('visibilitychange', visible);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('visibilitychange', visible);
      clearTimeout(this.timer);
      this.channel?.close();
    });

    // All'avvio, quando la rete torna (o si chiede di riprovare) e quando cambia un link salvato (link nuovo
    // dopo una revoca, gruppo aggiunto): si prova a inviare.
    const links = computed(() => this.devices.groups().map((g) => `${g.groupId}:${g.token}:${!!g.invalid}`).join('|'));
    effect(() => {
      this.connectivity.retry();
      this.connectivity.offline();
      links();
      untracked(() => void this.reload().then(() => this.flush()));
    });
  }

  /** Movimenti da inviare del gruppo. */
  forGroup(groupId: string): PendingEntry[] {
    return this.items().filter((i) => i.groupId === groupId);
  }

  async get(id: string): Promise<PendingEntry | null> {
    return this.store.get(id);
  }

  /** Rilegge la coda da IndexedDB (scritta anche da altre schede). */
  async reload(): Promise<void> {
    try {
      this.items.set(await this.store.all());
    } catch {
      // IndexedDB non disponibile: la coda resta vuota (e il form non può salvare offline).
    }
  }

  /**
   * Mette in coda un movimento nuovo del gruppo e prova subito a inviarlo. `id` è la chiave di idempotenza
   * già usata per un invio di cui non si è vista la risposta (`sent`): così il server non crea un doppione.
   * Gli errori di IndexedDB passano al chiamante: il movimento NON è stato salvato.
   */
  async add(groupId: string, input: PendingInput, sentId?: string): Promise<PendingEntry> {
    const now = new Date().toISOString();
    const saved = await this.store.add({
      id: sentId ?? newPendingId(),
      groupId,
      createdAt: now,
      updatedAt: now,
      ...input,
      status: 'pending',
      sent: !!sentId,
      attempts: sentId ? 1 : 0,
      failure: null,
      error: null,
    });
    await this.changed();
    return saved;
  }

  /** Sostituisce i dati di un movimento in coda (correzione dal form) e lo rimette in attesa di invio. */
  async edit(id: string, input: PendingInput): Promise<PendingEntry | null> {
    // updatedAt cambia sempre: un invio partito con i dati di prima non toglie dalla coda quelli nuovi.
    const saved = await this.store.update(id, (item) => ({
      ...item,
      ...input,
      updatedAt: new Date(Math.max(Date.now(), Date.parse(item.updatedAt) + 1)).toISOString(),
      status: 'pending',
      failure: null,
      error: null,
    }));
    await this.changed();
    return saved;
  }

  /**
   * Riprova un movimento rifiutato. Per la valuta del gruppo cambiata vale come conferma: si invia con la
   * valuta attuale (`groupCurrency`).
   */
  async retry(id: string, groupCurrency: string): Promise<void> {
    await this.store.update(id, (item) =>
      item.status === 'failed'
        ? { ...item, status: 'pending', failure: null, error: null, groupCurrency: item.failure === 'currency' ? groupCurrency : item.groupCurrency }
        : null,
    );
    this.backoff = 0;
    await this.changed();
  }

  /** Scarta un movimento da inviare: sparisce dal dispositivo senza arrivare al server. */
  async discard(id: string): Promise<void> {
    await this.store.delete(id);
    await this.changed(false);
  }

  /** Elimina la coda del gruppo (gruppo tolto dal dispositivo, dopo l'avviso). */
  async clearGroup(groupId: string): Promise<void> {
    try {
      await this.store.clearGroup(groupId);
    } catch {
      // IndexedDB non disponibile: non c'è nulla da eliminare.
    }
    await this.changed(false);
  }

  private async changed(send = true): Promise<void> {
    await this.reload();
    this.channel?.postMessage({});
    if (send) void this.flush();
  }

  /** Invia i movimenti in attesa di tutti i gruppi con un link valido. Una sola volta per volta (anche tra schede). */
  async flush(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!this.items().some((i) => i.status === 'pending')) return;
    this.running = true;
    clearTimeout(this.timer);
    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      if (locks) {
        await locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
          if (lock) await this.sendAll();
          else this.schedule(LOCKED_RETRY_MS);
        });
      } else await this.sendAll();
    } catch {
      // Errore imprevisto (IndexedDB): si riprova alla prossima occasione.
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        void this.flush();
      }
    }
  }

  private async sendAll(): Promise<void> {
    const items = await this.store.all();
    this.items.set(items);
    const groupIds = [...new Set(items.filter((i) => i.status === 'pending').map((i) => i.groupId))];
    if (!groupIds.length) return;
    this.sending.set(true);
    let sent = 0;
    let failed = 0;
    const sentGroups: string[] = [];
    try {
      for (const groupId of groupIds) {
        const group = this.devices.groups().find((g) => g.groupId === groupId);
        // Link revocato o gruppo tolto: si aspetta (link nuovo) senza perdere nulla.
        if (!group || group.invalid) continue;
        const outcome = await sendQueue(
          items.filter((i) => i.groupId === groupId),
          this.deps(group),
        );
        sent += outcome.sent.length;
        failed += outcome.failed.length;
        if (outcome.sent.length) sentGroups.push(groupId);
        if (outcome.stop === 'offline') break;
        if (outcome.stop === 'rateLimited') this.schedule(Math.max(1, outcome.retryAfterSeconds ?? 60) * 1000);
        else if (outcome.stop === 'server') this.schedule(Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.backoff++));
        else if (!outcome.stop) this.backoff = 0;
      }
    } finally {
      this.sending.set(false);
      this.items.set(await this.store.all().catch(() => this.items()));
    }
    if (sentGroups.length) this.channel?.postMessage({ sent: sentGroups });
    else if (failed) this.channel?.postMessage({});
    if (sent) {
      this.toasts.show(plural(sent, $localize`:@@core.offline.outbox.sent.one:Movimento inviato.`, $localize`:@@core.offline.outbox.sent.other:${sent}:count: movimenti inviati.`), 'success');
      if (sentGroups.includes(this.devices.active()?.groupId ?? '')) this.session.changed();
    }
    if (failed) {
      this.toasts.show(
        plural(
          failed,
          $localize`:@@core.offline.outbox.failed.one:Un movimento non è stato inviato: controllalo in Movimenti.`,
          $localize`:@@core.offline.outbox.failed.other:${failed}:count: movimenti non sono stati inviati: controllali in Movimenti.`,
        ),
        'error',
      );
    }
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  /** Chiamate per un gruppo: token esplicito e, per ogni movimento, il membro che l'ha scritto con la sua chiave. */
  private deps(group: SavedGroup): SendDeps {
    const c = this.api.client;
    const headers = (memberId: string | null) => {
      // La chiave si legge adesso: può essere stata aggiunta o tolta dopo che il movimento è stato scritto.
      const current = this.devices.groups().find((g) => g.groupId === group.groupId) ?? group;
      return credentialHeaders({ token: current.token, memberId, memberKey: memberKeyOf(current, memberId) });
    };
    return {
      me: () => callResult(c.GET('/api/me', { headers: { Authorization: `Bearer ${group.token}` } })),
      post: (item) =>
        callResult(
          c.POST('/api/entries', {
            headers: headers(item.memberId),
            params: { header: { 'Idempotency-Key': item.id } },
            body: item.request,
          }),
        ),
      put: (item, entryId, expectedVersion) =>
        callResult(
          c.PUT('/api/entries/{id}', {
            headers: headers(item.memberId),
            params: { path: { id: entryId } },
            body: { ...item.request, expectedVersion },
          }),
        ),
      patch: (item, fields) => this.store.update(item.id, (cur) => (cur.updatedAt === item.updatedAt ? { ...cur, ...fields } : null)),
      remove: (item) => this.store.delete(item.id, item.updatedAt),
    };
  }
}
