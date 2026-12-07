import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import type { MemberKey } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { plural } from '../core/domain/format';
import { MemberKeys } from '../core/group/member-keys';
import { GroupSession } from '../core/group/session';
import { Confirm, offlineHintText, Toasts, inputValue } from '../core/ui/ui';
import { CopyLink, copyLink } from './copy-link';
import { KeyRemover, removeKeyPrompt } from './key-removal';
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
  imports: [Icon, DateTimePipe, CopyLink],
  template: `
    @if (session.self(); as me) {
      @if (!me.isProtected) {
        @if (!session.readOnly()) {
          <section class="card stack" aria-labelledby="protection-title">
            <h2 id="protection-title" class="card__title" i18n="@@shared.protection.offer.title"><app-icon name="lock" /> Proteggi il tuo nome</h2>
            <p class="muted" i18n="@@shared.protection.offer.text">
              Adesso chiunque abbia il link del gruppo può scegliere «{{ me.name }}» in «Chi sei?». Con la protezione il nome si usa
              solo da questo dispositivo e da quelli a cui lo passi con il link personale. Per gli altri nomi non cambia nulla.
            </p>
            <label class="field">
              <span class="field__label" i18n="@@shared.protection.deviceName">Nome di questo dispositivo (facoltativo)</span>
              <input class="input" maxlength="60" placeholder="Es. Telefono" i18n-placeholder="@@shared.protection.deviceName.placeholder" autocomplete="off" [value]="label()" (input)="label.set(value($event))" />
            </label>
            <button type="button" class="btn btn--primary" [disabled]="busy() || offline()" (click)="protect(me.name)" i18n="@@shared.protection.protect">
              <app-icon name="lock" /> Proteggi il mio nome su questo dispositivo
            </button>
            @if (offline()) {
              <p class="muted small" role="note">{{ offlineHint }}</p>
            }
            <p class="muted small" i18n="@@shared.protection.offer.keyNote">
              La chiave resta su questo dispositivo, insieme al link del gruppo. Se perdi il dispositivo o svuoti i dati del browser,
              la protezione si può solo far azzerare dall'amministrazione.
            </p>
          </section>
        }
      } @else if (session.selfProtected()) {
        <section class="card stack" aria-labelledby="protection-title">
          <h2 id="protection-title" class="card__title" i18n="@@shared.protection.active.title"><app-icon name="lock" /> Nome protetto</h2>
          <p class="muted" i18n="@@shared.protection.active.text">«{{ me.name }}» si usa solo dai dispositivi che ne hanno la chiave. Nello storico le modifiche fatte da lì sono segnate come verificate.</p>
          @if (keys(); as list) {
            <ul class="list">
              @for (k of list; track k.id) {
                <li class="list__item">
                  <span class="list__main">
                    @if (k.kind === 'link') {
                      <ng-container i18n="@@shared.protection.pendingLink">
                      Link personale non ancora usato
                      <span class="protection__meta">scade il {{ k.expiresAt ?? '' | dateTime }}</span>
                      </ng-container>
                    } @else {
                      {{ k.label || unnamedDevice }}
                      @if (k.isCurrent) {
                        <span class="badge badge--primary" i18n="@@shared.protection.thisDevice">questo dispositivo</span>
                      }
                      <span class="protection__meta">
                        <ng-container i18n="@@shared.protection.addedOn">
                        aggiunto il {{ k.createdAt | dateTime }}
                        </ng-container>
                        @if (k.lastUsedAt) {
                          <ng-container i18n="@@shared.protection.lastUsedOn">
                          · ultimo uso il {{ k.lastUsedAt | dateTime }}
                          </ng-container>
                        }
                      </span>
                    }
                  </span>
                  @if (canChange()) {
                    <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="busy()" [attr.aria-label]="removeLabel(k)" (click)="remove(k, me.name)">
                      {{ removeText(k) }}
                    </button>
                  }
                </li>
              }
            </ul>
            <p class="muted small">{{ deviceCount() }}</p>
          } @else if (!offline()) {
            <p class="muted small" role="status" i18n="@@shared.protection.loading">Caricamento dei dispositivi…</p>
          }
          @if (session.readOnly()) {
            <p class="muted small" role="note" i18n="@@shared.protection.readOnly">Il gruppo è archiviato: la protezione resta com'è.</p>
          } @else {
            <button type="button" class="btn btn--ghost" [disabled]="busy() || offline()" (click)="createLink()" i18n="@@shared.protection.createLink">
              <app-icon name="share" /> Usa il mio nome su un altro dispositivo
            </button>
            @if (offline()) {
              <p class="muted small" role="note">{{ offlineHint }}</p>
            }
          }
          @if (link(); as url) {
            <div class="banner banner--warning" role="alert">
              <app-icon name="alert" />
              <span i18n="@@shared.protection.linkWarning">
                <strong>Chi ha questo link può usare il tuo nome.</strong> Mandalo solo a te, su un altro tuo dispositivo: non nella chat
                del gruppo. Vale una volta sola e scade dopo 7 giorni.
              </span>
            </div>
            <app-copy-link [url]="url" testId="personal-link" [copied]="copied">
              <span class="field__label" i18n="@@shared.protection.linkLabel">Link personale</span>
              @if (canShare) {
                <button type="button" class="btn btn--ghost" (click)="share(url)" i18n="@@shared.protection.share"><app-icon name="share" /> Condividi</button>
              }
              <button type="button" class="btn btn--ghost" (click)="link.set(null)" i18n="@@shared.protection.hideLink">Nascondi</button>
            </app-copy-link>
            <p class="muted small" i18n="@@shared.protection.linkHowTo">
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
  private readonly remover = inject(KeyRemover);
  private readonly toasts = inject(Toasts);
  private readonly confirm = inject(Confirm);
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = offlineHintText();
  protected readonly value = inputValue;
  protected readonly canShare = typeof navigator.share === 'function';
  protected readonly copied = $localize`:@@shared.protection.copied:Link personale copiato negli appunti.`;
  protected readonly unnamedDevice = $localize`:@@shared.protection.unnamedDevice:Dispositivo senza nome`;

  protected readonly label = signal('');
  protected readonly busy = signal(false);
  /** Dispositivi e link personali in sospeso; null finché non sono stati caricati. */
  protected readonly keys = signal<MemberKey[] | null>(null);
  /** Link personale appena creato: resta solo in memoria, finché la scheda è aperta. */
  protected readonly link = signal<string | null>(null);
  protected readonly canChange = computed(() => !this.session.readOnly() && !this.offline());
  protected readonly deviceCount = computed(() => {
    const n = (this.keys() ?? []).filter((k) => k.kind === 'device').length;
    return plural(
      n,
      $localize`:@@common.count.devices.one:${n}:count: dispositivo`,
      $localize`:@@common.count.devices.other:${n}:count: dispositivi`,
    );
  });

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
      this.toasts.show($localize`:@@shared.protection.protected:Nome protetto: «${name}:name:» adesso si usa solo da questo dispositivo.`, 'success');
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
    if (k.kind === 'link') return $localize`:@@shared.protection.remove.link.ariaLabel:Elimina il link personale non ancora usato`;
    if (k.isCurrent) return $localize`:@@shared.protection.remove.current.ariaLabel:Togli questo dispositivo`;
    return k.label
      ? $localize`:@@shared.protection.remove.device.ariaLabel:Togli ${k.label}:device:`
      : $localize`:@@shared.protection.remove.unnamed.ariaLabel:Togli il dispositivo senza nome`;
  }

  protected removeText(k: MemberKey): string {
    return k.kind === 'link' ? $localize`:@@common.delete:Elimina` : $localize`:@@shared.protection.remove:Togli`;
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
      this.toasts.show($localize`:@@shared.protection.gone:Non c'è più: l'elenco è stato aggiornato.`, 'info');
      return;
    }
    const last = k.kind === 'device' && list.filter((x) => x.kind === 'device').length <= 1;
    if (!(await this.confirm.ask(removeKeyPrompt(k, name, last)))) return;
    this.busy.set(true);
    try {
      const outcome = await this.remover.removeKey(group, memberId, k, name, last);
      if (outcome === 'unprotected') this.toasts.show($localize`:@@shared.protection.unprotected:Protezione tolta da «${name}:name:».`, 'success');
      if (outcome !== 'removed') return;
      await this.load(memberId);
      this.toasts.show(
        k.kind === 'link'
          ? $localize`:@@shared.protection.linkRemoved:Link personale eliminato.`
          : $localize`:@@shared.protection.deviceRemoved:Dispositivo tolto.`,
        'success',
      );
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(false);
    }
  }

  protected async share(url: string): Promise<void> {
    try {
      await navigator.share({
        title: $localize`:@@shared.protection.share.title:PandaCount · ${this.session.groupName()}:group: · link personale`,
        url,
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      await copyLink(this.toasts, url, this.copied);
    }
  }
}
