import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import type { MemberKey } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { DeviceGroups } from '../core/group/device-groups';
import { plural } from '../core/domain/format';
import { MemberKeys } from '../core/group/member-keys';
import { GroupSession } from '../core/group/session';
import { Confirm, OFFLINE_HINT, Toasts, copyText, inputValue } from '../core/ui/ui';
import { Icon } from './icon';
import { DateTimePipe } from './pipes';

/**
 * Protezione del proprio nome con una chiave salvata su questo dispositivo: attivarla, vedere e togliere i
 * dispositivi, creare il link personale per un altro dispositivo. Compare in "Chi sei?" e in "Membri"
 * quando è stato scelto un nome.
 */
@Component({
  selector: 'app-name-protection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, DateTimePipe],
  template: `
    @if (session.self(); as me) {
      @if (!me.isProtected) {
        @if (!session.readOnly()) {
          <section class="card stack" aria-labelledby="protection-title">
            <h2 id="protection-title" class="card__title"><app-icon name="lock" /> Proteggi il tuo nome</h2>
            <p class="muted">
              Adesso chiunque abbia il link del gruppo può scegliere «{{ me.name }}» in «Chi sei?». Con la protezione il nome si usa
              solo da questo dispositivo e da quelli a cui lo passi con il link personale. Per gli altri nomi non cambia nulla.
            </p>
            <label class="field">
              <span class="field__label">Nome di questo dispositivo (facoltativo)</span>
              <input class="input" maxlength="60" placeholder="Es. Telefono" autocomplete="off" [value]="label()" (input)="label.set(value($event))" />
            </label>
            <button type="button" class="btn btn--primary" [disabled]="busy() || offline()" (click)="protect(me.name)">
              <app-icon name="lock" /> Proteggi il mio nome su questo dispositivo
            </button>
            @if (offline()) {
              <p class="muted small" role="note">{{ offlineHint }}</p>
            }
            <p class="muted small">
              La chiave resta su questo dispositivo, insieme al link del gruppo. Se perdi il dispositivo o svuoti i dati del browser,
              la protezione si può solo far azzerare dall'amministrazione.
            </p>
          </section>
        }
      } @else if (session.selfProtected()) {
        <section class="card stack" aria-labelledby="protection-title">
          <h2 id="protection-title" class="card__title"><app-icon name="lock" /> Nome protetto</h2>
          <p class="muted">«{{ me.name }}» si usa solo dai dispositivi che ne hanno la chiave. Nello storico le modifiche fatte da lì sono segnate come verificate.</p>
          @if (keys(); as list) {
            <ul class="list">
              @for (k of list; track k.id) {
                <li class="list__item">
                  <span class="list__main">
                    @if (k.kind === 'link') {
                      Link personale non ancora usato
                      <span class="protection__meta">scade il {{ k.expiresAt ?? '' | dateTime }}</span>
                    } @else {
                      {{ k.label || 'Dispositivo senza nome' }}
                      @if (k.isCurrent) {
                        <span class="badge badge--primary">questo dispositivo</span>
                      }
                      <span class="protection__meta">
                        aggiunto il {{ k.createdAt | dateTime }}
                        @if (k.lastUsedAt) {
                          · ultimo uso il {{ k.lastUsedAt | dateTime }}
                        }
                      </span>
                    }
                  </span>
                  @if (canChange()) {
                    <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="busy()" [attr.aria-label]="removeLabel(k)" (click)="remove(k, me.name)">
                      {{ k.kind === 'link' ? 'Elimina' : 'Togli' }}
                    </button>
                  }
                </li>
              }
            </ul>
            <p class="muted small">{{ deviceCount() }}</p>
          } @else if (!offline()) {
            <p class="muted small" role="status">Caricamento dei dispositivi…</p>
          }
          @if (session.readOnly()) {
            <p class="muted small" role="note">Il gruppo è archiviato: la protezione resta com'è.</p>
          } @else {
            <button type="button" class="btn btn--ghost" [disabled]="busy() || offline()" (click)="createLink()">
              <app-icon name="share" /> Usa il mio nome su un altro dispositivo
            </button>
            @if (offline()) {
              <p class="muted small" role="note">{{ offlineHint }}</p>
            }
          }
          @if (link(); as url) {
            <div class="banner banner--warning" role="alert">
              <app-icon name="alert" />
              <span>
                <strong>Chi ha questo link può usare il tuo nome.</strong> Mandalo solo a te, su un altro tuo dispositivo: non nella chat
                del gruppo. Vale una volta sola e scade dopo 7 giorni.
              </span>
            </div>
            <label class="field">
              <span class="field__label">Link personale</span>
              <input class="input input--mono" readonly data-testid="personal-link" [value]="url" (focus)="select($event)" />
            </label>
            <div class="row">
              <button type="button" class="btn btn--primary" (click)="copy(url)"><app-icon name="copy" /> Copia</button>
              @if (canShare) {
                <button type="button" class="btn btn--ghost" (click)="share(url)"><app-icon name="share" /> Condividi</button>
              }
              <button type="button" class="btn btn--ghost" (click)="link.set(null)">Nascondi</button>
            </div>
            <p class="muted small">
              Sull'altro dispositivo aprilo nel browser. Nell'app installata (per esempio su iPhone) incollalo nella pagina iniziale,
              in «Incolla il link del gruppo».
            </p>
          }
        </section>
      }
    }
  `,
})
export class NameProtection {
  protected readonly session = inject(GroupSession);
  private readonly memberKeys = inject(MemberKeys);
  private readonly devices = inject(DeviceGroups);
  private readonly toasts = inject(Toasts);
  private readonly confirm = inject(Confirm);
  private readonly router = inject(Router);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = OFFLINE_HINT;
  protected readonly value = inputValue;
  protected readonly canShare = typeof navigator.share === 'function';

  protected readonly label = signal('');
  protected readonly busy = signal(false);
  /** Dispositivi e link personali in sospeso; null finché non sono stati caricati. */
  protected readonly keys = signal<MemberKey[] | null>(null);
  /** Link personale appena creato: resta solo in memoria, finché la scheda è aperta. */
  protected readonly link = signal<string | null>(null);
  protected readonly canChange = computed(() => !this.session.readOnly() && !this.offline());
  protected readonly deviceCount = computed(() =>
    plural((this.keys() ?? []).filter((k) => k.kind === 'device').length, 'dispositivo', 'dispositivi'),
  );

  /** Il nome scelto, se è protetto su questo dispositivo: elenco e link personale riguardano lui. */
  private readonly protectedMemberId = computed(() => (this.session.selfProtected() ? this.session.memberId() : null));

  constructor() {
    // Elenco e link personale si azzerano solo quando cambia il nome (o la sua protezione): la rete che va e
    // viene non deve far sparire il link appena creato, che non si può più mostrare.
    effect(() => {
      this.protectedMemberId();
      untracked(() => {
        this.link.set(null);
        this.keys.set(null);
      });
    });
    // Con il nome protetto su questo dispositivo si carica l'elenco (di nuovo quando torna la rete).
    effect(() => {
      const memberId = this.protectedMemberId();
      const online = !this.offline();
      untracked(() => {
        if (memberId && online) void this.load(memberId);
      });
    });
  }

  private async load(memberId: string): Promise<void> {
    try {
      const list = await this.memberKeys.list(memberId);
      if (this.session.memberId() === memberId) this.keys.set(list);
    } catch {
      // Senza rete o con la chiave appena rifiutata: l'elenco resta com'era (del rifiuto si occupa GroupSession).
    }
  }

  protected async protect(name: string): Promise<void> {
    this.busy.set(true);
    try {
      await this.memberKeys.protect(this.label());
      this.label.set('');
      await this.session.reloadMembers();
      this.session.changed();
      this.toasts.show(`Nome protetto: «${name}» adesso si usa solo da questo dispositivo.`, 'success');
    } catch (e) {
      this.toasts.error(e);
      // Qualcun altro può averlo protetto nel frattempo: l'elenco aggiornato mostra il lucchetto.
      await this.session.reloadMembers().catch(() => undefined);
    } finally {
      this.busy.set(false);
    }
  }

  protected async createLink(): Promise<void> {
    const memberId = this.session.memberId();
    if (!memberId) return;
    this.busy.set(true);
    try {
      this.link.set(await this.memberKeys.createPersonalLink(location.origin));
      await this.load(memberId);
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(false);
    }
  }

  protected removeLabel(k: MemberKey): string {
    if (k.kind === 'link') return 'Elimina il link personale non ancora usato';
    return `Togli ${k.isCurrent ? 'questo dispositivo' : k.label || 'il dispositivo senza nome'}`;
  }

  protected async remove(k: MemberKey, name: string): Promise<void> {
    const group = this.session.group();
    const memberId = this.session.memberId();
    if (!group || !memberId) return;
    // L'elenco mostrato può essere vecchio (un dispositivo aggiunto o tolto altrove): prima di chiedere
    // conferma si rilegge dal server, perché da lì dipende se questo è l'ultimo dispositivo.
    let list: MemberKey[];
    this.busy.set(true);
    try {
      list = await this.memberKeys.list(memberId);
    } catch (e) {
      this.toasts.error(e);
      return;
    } finally {
      this.busy.set(false);
    }
    if (this.session.memberId() !== memberId) return;
    this.keys.set(list);
    if (!list.some((x) => x.id === k.id)) {
      this.toasts.show('Non c\'è più: l\'elenco è stato aggiornato.', 'info');
      return;
    }
    const last = k.kind === 'device' && list.filter((x) => x.kind === 'device').length <= 1;
    const ok = await this.confirm.ask(
      k.kind === 'link'
        ? { title: 'Eliminare il link personale?', message: 'Chi lo ha ricevuto non potrà più usarlo.', confirmLabel: 'Elimina', danger: true }
        : last
          ? {
              title: `Togliere la protezione da «${name}»?`,
              message: 'È l\'ultimo dispositivo: chiunque abbia il link del gruppo potrà di nuovo scegliere questo nome.',
              confirmLabel: 'Togli la protezione',
              danger: true,
            }
          : k.isCurrent
            ? {
                title: 'Togliere questo dispositivo?',
                message: `Da qui non si potrà più usare «${name}»: per riprenderlo servirà un link personale creato da un altro dispositivo.`,
                confirmLabel: 'Togli questo dispositivo',
                danger: true,
              }
            : {
                title: `Togliere ${k.label ? `«${k.label}»` : 'il dispositivo'}?`,
                message: `Da quel dispositivo non si potrà più usare «${name}».`,
                confirmLabel: 'Togli',
                danger: true,
              },
    );
    if (!ok) return;
    this.busy.set(true);
    try {
      await this.memberKeys.remove(memberId, k);
      if (k.isCurrent) {
        // Questo dispositivo non ha più la chiave. Se il nome resta protetto non lo può più dichiarare: lo si
        // lascia subito (nessuna richiesta deve partire con il nome e senza chiave), poi decide il server,
        // non l'elenco di prima: nel frattempo un altro dispositivo può essere stato aggiunto o tolto.
        if (!last) this.devices.update(group.groupId, { memberId: null, whoChosen: false });
        const members = await this.memberKeys.membersAsGuest(group).catch(() => null);
        const stillProtected = members ? !!members.find((m) => m.id === memberId)?.isProtected : !last;
        if (members) this.session.members.set(members);
        if (stillProtected) {
          this.devices.update(group.groupId, { memberId: null, whoChosen: false });
          this.session.whoNotice.set(`Questo dispositivo non usa più il nome «${name}». Scegli chi sei.`);
          await this.session.refresh().catch(() => undefined);
          void this.router.navigateByUrl('/chi-sei');
          return;
        }
        this.devices.update(group.groupId, { memberId, whoChosen: true });
        this.session.changed();
        this.toasts.show(`Protezione tolta da «${name}».`, 'success');
        return;
      }
      await this.session.reloadMembers();
      this.session.changed();
      await this.load(memberId);
      this.toasts.show(k.kind === 'link' ? 'Link personale eliminato.' : 'Dispositivo tolto.', 'success');
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(false);
    }
  }

  protected async copy(url: string): Promise<void> {
    if (await copyText(url)) this.toasts.show('Link personale copiato negli appunti.', 'success');
    else this.toasts.show('Copia non riuscita: seleziona il link e copialo a mano.', 'error');
  }

  protected async share(url: string): Promise<void> {
    try {
      await navigator.share({ title: `PandaCount · ${this.session.groupName()} · link personale`, url });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      await this.copy(url);
    }
  }

  protected select(e: Event): void {
    (e.target as HTMLInputElement).select();
  }
}
