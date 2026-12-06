import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { ApiError, ApiStatus, GroupApi, type Me, type Member, unwrap } from './api';
import { DeviceGroups } from './device-groups';
import { Toasts } from './ui';

/** Gruppo attivo: dati di /api/me, membri, stato di sola lettura. */
@Injectable({ providedIn: 'root' })
export class GroupSession {
  private readonly devices = inject(DeviceGroups);
  private readonly api = inject(GroupApi);
  private readonly status = inject(ApiStatus);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);

  readonly group = this.devices.active;
  readonly me = signal<Me | null>(null);
  readonly members = signal<Member[]>([]);
  readonly activeMembers = computed(() => this.members().filter((m) => !m.isArchived));
  readonly memberId = computed(() => this.group()?.memberId ?? null);
  readonly self = computed(() => this.members().find((m) => m.id === this.memberId()) ?? null);
  readonly currency = computed(() => this.me()?.group.currency ?? 'EUR');
  readonly groupName = computed(() => this.me()?.group.name ?? this.group()?.name ?? '');
  readonly readOnly = computed(() => this.me()?.group.isArchived ?? this.group()?.isArchived ?? false);
  /** Stato del caricamento di /api/me e dei membri del gruppo attivo. */
  readonly loadState = signal<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  readonly loadError = signal('');
  /** Incrementato dopo ogni modifica: le pagine lo leggono per ricaricare i dati. */
  readonly version = signal(0);

  private loading: Promise<void> | null = null;
  private loadedFor: string | null = null;
  private loadingFor: string | null = null;

  constructor() {
    this.api.setCredentials(() => {
      const g = this.devices.active();
      return g && !g.invalid ? { token: g.token, memberId: g.memberId } : null;
    });

    // 401 da un token salvato: il gruppo diventa "link non valido" (resta finché l'utente non lo rimuove).
    effect(() => {
      const token = this.status.rejectedToken();
      if (!token) return;
      untracked(() => {
        const g = this.devices.groups().find((x) => x.token === token);
        if (g) {
          this.devices.update(g.groupId, { invalid: true });
          if (this.devices.active()?.groupId === g.groupId) void this.router.navigateByUrl('/link-non-valido');
        }
        this.status.rejectedToken.set(null);
      });
    });
  }

  /** Carica /api/me e i membri del gruppo attivo (una volta per gruppo, poi su richiesta). */
  ensureLoaded(): Promise<void> {
    const id = this.group()?.groupId ?? null;
    if (id && this.loadedFor === id && this.me()) return Promise.resolve();
    return this.refresh();
  }

  refresh(): Promise<void> {
    const id = this.group()?.groupId ?? null;
    if (this.loading && this.loadingFor === id) return this.loading;
    this.loadingFor = id;
    if (this.loadState() !== 'loaded' || this.loadedFor !== id) this.loadState.set('loading');
    const p: Promise<void> = this.load().then(
      () => {
        if (this.loadedFor === id && this.group()?.groupId === id) {
          this.loadState.set('loaded');
          this.loadError.set('');
        }
      },
      (e: unknown) => {
        if (this.group()?.groupId === id) {
          this.loadError.set(e instanceof Error ? e.message : 'Errore sconosciuto.');
          this.loadState.set('error');
        }
        throw e;
      },
    );
    const done: Promise<void> = p.finally(() => {
      if (this.loading === done) this.loading = null;
    });
    this.loading = done;
    return done;
  }

  private async load(): Promise<void> {
    const g = this.group();
    if (!g || g.invalid) return;
    if (this.loadedFor !== g.groupId) {
      this.me.set(null);
      this.members.set([]);
    }
    let me: Me;
    try {
      me = await unwrap(this.api.client.GET('/api/me'));
    } catch (e) {
      // Il membro salvato non esiste più nel gruppo (400), oppure è protetto da una passkey e su questo
      // dispositivo non c'è la sessione verificata (403): si torna a "Chi sei?".
      if (e instanceof ApiError && (e.status === 400 || e.status === 403) && g.memberId) {
        this.devices.update(g.groupId, { memberId: null, whoChosen: false });
        me = await unwrap(this.api.client.GET('/api/me'));
      } else throw e;
    }
    const members = await unwrap(this.api.client.GET('/api/members', { params: { query: { includeArchived: true } } }));
    if (this.group()?.groupId !== g.groupId) return; // nel frattempo è stato scelto un altro gruppo
    this.me.set(me);
    this.members.set(members);
    this.loadedFor = g.groupId;
    if (me.group.name !== g.name || me.group.isArchived !== g.isArchived) {
      this.devices.update(g.groupId, { name: me.group.name, isArchived: me.group.isArchived });
    }
  }

  async reloadMembers(): Promise<void> {
    this.members.set(await unwrap(this.api.client.GET('/api/members', { params: { query: { includeArchived: true } } })));
  }

  chooseMember(memberId: string | null): void {
    const g = this.group();
    if (!g) return;
    this.devices.update(g.groupId, { memberId, whoChosen: true });
    // Un errore (rete) resta in loadState/loadError e le pagine lo mostrano con "Riprova"; qui solo un avviso.
    this.refresh().catch((e: unknown) => this.toasts.error(e));
  }

  /** Dopo una modifica: le pagine aperte ricaricano. */
  changed(): void {
    this.version.update((v) => v + 1);
  }

  switchTo(groupId: string): void {
    this.devices.activate(groupId);
    this.loadedFor = null;
    this.me.set(null);
    this.members.set([]);
    this.loadState.set('idle');
    this.changed();
    this.refresh().catch(() => undefined);
  }

  memberName(id: string): string {
    return this.members().find((m) => m.id === id)?.name ?? '—';
  }
}
