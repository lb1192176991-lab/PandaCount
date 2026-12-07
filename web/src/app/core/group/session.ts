import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { ApiError, ApiStatus, GroupApi, MEMBER_HEADER, MEMBER_KEY_HEADER, type Me, type Member, type RejectedRequest, isMemberKeyCode, isNetworkError, unwrap } from '../http/api';
import { Connectivity } from '../http/connectivity';
import { CredentialGuard } from './credential-guard';
import { DeviceGroups, memberKeyOf } from './device-groups';
import { OfflineStore } from '../offline/offline-store';
import { Toasts } from '../ui/ui';

/** Attesa massima della rete all'apertura quando sul dispositivo ci sono già i dati salvati. */
const SAVED_FIRST_AFTER_MS = 800;

/** Gruppo attivo: dati di /api/me, membri, stato di sola lettura. */
@Injectable({ providedIn: 'root' })
export class GroupSession {
  private readonly devices = inject(DeviceGroups);
  private readonly api = inject(GroupApi);
  private readonly guard = inject(CredentialGuard);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);
  private readonly connectivity = inject(Connectivity);
  private readonly store = inject(OfflineStore);

  readonly group = this.devices.active;
  readonly me = signal<Me | null>(null);
  readonly members = signal<Member[]>([]);
  readonly activeMembers = computed(() => this.members().filter((m) => !m.isArchived));
  readonly memberId = computed(() => this.group()?.memberId ?? null);
  readonly self = computed(() => this.members().find((m) => m.id === this.memberId()) ?? null);
  /** Il nome scelto è protetto e questo dispositivo ne ha la chiave. */
  readonly selfProtected = computed(() => !!this.self()?.isProtected && memberKeyOf(this.group()) !== null);
  /** Avviso da mostrare in "Chi sei?" (es. link personale già usato). */
  readonly whoNotice = signal('');
  /**
   * Nome che il server ha rifiutato a questo dispositivo: "Chi sei?" spiega perché. Salvato con il gruppo,
   * resta anche ricaricando l'app; non vale più appena c'è di nuovo un nome scelto (anche da link personale).
   */
  readonly whoRejected = computed(() => {
    const g = this.group();
    return g && !g.memberId ? (g.rejected ?? null) : null;
  });
  readonly currency = computed(() => this.me()?.group.currency ?? 'EUR');
  readonly groupName = computed(() => this.me()?.group.name ?? this.group()?.name ?? '');
  readonly readOnly = computed(() => this.me()?.group.isArchived ?? this.group()?.isArchived ?? false);
  /** Senza rete: si vedono i dati salvati sul dispositivo e non si possono fare modifiche. */
  readonly offline = this.connectivity.offline;
  /** Le modifiche sono possibili: gruppo non archiviato e rete presente. */
  readonly canEdit = computed(() => !this.readOnly() && !this.offline());
  /** Stato del caricamento di /api/me e dei membri del gruppo attivo. */
  readonly loadState = signal<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  readonly loadError = signal('');
  /** Incrementato dopo ogni modifica: le pagine lo leggono per ricaricare i dati. */
  readonly version = signal(0);

  private loading: Promise<void> | null = null;
  private loadedFor: string | null = null;
  private loadingFor: string | null = null;

  constructor() {
    // 403 "nome protetto" su una richiesta qualsiasi: il nome scelto non si può più usare da questo dispositivo.
    // (Il 401 di un link revocato lo gestisce CredentialGuard da solo.)
    inject(ApiStatus).memberRejected.subscribe((rejected) => this.memberRejected(rejected));

    // Rete tornata (o richiesta di riprovare): si ricarica il gruppo e, se il server risponde, le pagine.
    effect(() => {
      if (!this.connectivity.retry()) return;
      untracked(() => {
        const g = this.group();
        if (!g || g.invalid) return;
        this.refresh().then(
          () => {
            if (!this.connectivity.offline()) this.changed();
          },
          () => undefined,
        );
      });
    });

    // Rete di sicurezza: via i dati offline di gruppi tolti dal dispositivo o con il link revocato.
    void this.store.prune(this.devices.groups().filter((g) => !g.invalid).map((g) => g.groupId));
  }

  /**
   * Carica /api/me e i membri del gruppo attivo (una volta per gruppo, poi su richiesta). Se sul dispositivo
   * ci sono i dati dell'ultima sincronizzazione si parte subito da quelli e la rete aggiorna dopo.
   */
  async ensureLoaded(): Promise<void> {
    const g = this.group();
    if (g && this.loadedFor === g.groupId && this.me()) return;
    if (g && !g.invalid && (await this.showSaved(g.groupId))) {
      // Con una rete veloce si aspetta la risposta: niente dati vecchi per un attimo e, se il link è stato
      // revocato, le pagine non partono nemmeno (una sola richiesta rifiutata). Oltre l'attesa, o senza
      // rete, si va avanti con i dati salvati e l'aggiornamento arriva dopo.
      const refreshed = this.refresh().catch(() => undefined);
      await Promise.race([refreshed, new Promise((resolve) => setTimeout(resolve, SAVED_FIRST_AFTER_MS))]);
      return;
    }
    return this.refresh();
  }

  /**
   * Nome protetto rifiutato dal server: CredentialGuard decide se eliminare la chiave locale; qui si torna a
   * "Chi sei?" con un avviso (chiave eliminata) o si fanno ricaricare le pagine (richiesta vecchia).
   */
  private memberRejected(rejected: RejectedRequest): void {
    const outcome = this.guard.dropRejectedMember(rejected);
    if (!outcome) return;
    if (outcome === 'stale') this.changed();
    else {
      const g = this.devices.groups().find((x) => x.token === rejected.token);
      if (g) this.devices.update(g.groupId, { rejected: { name: this.memberName(rejected.memberId), hadKey: rejected.hadKey } });
      void this.router.navigateByUrl('/chi-sei');
    }
    this.refresh().catch(() => undefined);
  }

  /** Mostra i dati salvati del gruppo, se non c'è già qualcosa di più recente. true se il gruppo ha dei dati. */
  private async showSaved(groupId: string): Promise<boolean> {
    if (this.loadedFor === groupId && this.me()) return true;
    const saved = await this.store.group(groupId);
    if (this.group()?.groupId !== groupId) return false;
    if (this.loadedFor === groupId && this.me()) return true;
    if (!saved) return false;
    this.me.set(saved.me);
    this.members.set(saved.members);
    this.loadedFor = groupId;
    this.loadState.set('loaded');
    this.loadError.set('');
    return true;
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
          this.loadError.set(e instanceof Error ? e.message : $localize`:@@core.group.unknownError:Errore sconosciuto.`);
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
    let g = this.group();
    if (!g || g.invalid) return;
    if (g.pendingKeys) {
      // Una chiave è partita verso il server senza che si sia vista la risposta (risposta persa, app chiusa a
      // metà): prima di tutto si chiede al server se la riconosce. Il modulo si carica solo in questo caso.
      const check = (memberId: string, key: string) =>
        unwrap(this.api.client.GET('/api/me', { headers: { [MEMBER_HEADER]: memberId, [MEMBER_KEY_HEADER]: key } }));
      await import('./pending-keys').then((m) => m.reconcilePendingKeys(g!, this.devices, check)).catch(() => undefined);
      g = this.group();
      if (!g) return;
    }
    if (this.loadedFor !== g.groupId) {
      this.me.set(null);
      this.members.set([]);
      await this.showSaved(g.groupId);
      if (this.group()?.groupId !== g.groupId) return;
    }
    let me: Me;
    let members: Member[];
    try {
      const key = memberKeyOf(this.group());
      try {
        me = await unwrap(this.api.client.GET('/api/me'));
      } catch (e) {
        // Il membro salvato non esiste più nel gruppo: si torna a "Chi sei?".
        if (e instanceof ApiError && e.status === 400 && g.memberId) {
          this.devices.update(g.groupId, { memberId: null, whoChosen: false });
        } else if (e instanceof ApiError && e.status === 403 && isMemberKeyCode(e.code) && g.memberId) {
          // Nome protetto che questo dispositivo non può (più) usare: via la chiave locale, si torna a "Chi sei?".
          this.memberRejected({ token: g.token, memberId: g.memberId, hadKey: key !== null, key });
        } else throw e;
        me = await unwrap(this.api.client.GET('/api/me'));
      }
      members = await unwrap(this.api.client.GET('/api/members', { params: { query: { includeArchived: true } } }));
    } catch (e) {
      // Senza rete restano i dati salvati sul dispositivo (se ci sono): non è un errore da mostrare.
      if (isNetworkError(e) && this.loadedFor === g.groupId && this.me() && this.group()?.groupId === g.groupId) return;
      throw e;
    }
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
    this.whoNotice.set('');
    this.devices.update(g.groupId, { memberId, whoChosen: true, rejected: undefined });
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
    // L'avviso di un nome rifiutato resta con il suo gruppo (in localStorage): si vede tornandoci.
    this.whoNotice.set('');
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
