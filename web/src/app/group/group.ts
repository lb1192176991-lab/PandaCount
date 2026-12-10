import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { DeviceGroups } from '../core/group/device-groups';
import { type ExportKind, Exports } from '../core/http/exports';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { Outbox } from '../core/offline/outbox';
import { pendingLostWarning } from '../core/offline/pending-entry';
import { Confirm, Toasts } from '../core/ui/ui';
import { copyLink } from '../shared/copy-link';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { ThemePicker } from '../shared/theme-picker';

@Component({
  selector: 'app-group',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Avatar, ThemePicker],
  template: `
    <div class="page__head">
      <h1 class="page__title">{{ session.groupName() }}</h1>
      <p class="muted">
        <ng-container i18n="@@group.currency">Valuta {{ session.currency() }}</ng-container>
        @if (session.readOnly()) {
          · <span class="badge" i18n="@@group.badge.archived">archiviato</span>
        }
      </p>
    </div>

    <section class="card stack">
      <h2 class="card__title" i18n="@@group.invite.title">Invita gli altri</h2>
      <p class="muted" i18n="@@group.invite.intro">Chi ha il link entra nel gruppo senza account. Mandalo solo alle persone del gruppo.</p>
      <div class="row">
        <button type="button" class="btn btn--primary" (click)="share()" i18n="@@group.invite.share"><app-icon name="share" /> Condividi link</button>
        @if (linkShown()) {
          <button type="button" class="btn btn--ghost" (click)="copy()" i18n="@@group.invite.copy"><app-icon name="copy" /> Copia</button>
        }
      </div>
      @if (linkShown()) {
        <label class="field">
          <span class="field__label" i18n="@@group.invite.linkLabel">Link del gruppo</span>
          <input class="input input--mono" readonly [value]="link()" (focus)="select($event)" />
        </label>
      }
    </section>

    <section class="card">
      <ul class="list">
        <li>
          <a class="list__item list__button" routerLink="/chi-sei">
            @if (session.self(); as me) {
              <app-avatar [name]="me.name" [id]="me.id" size="sm" />
              <span class="list__main" i18n="@@group.who.self">Sei <strong>{{ me.name }}</strong></span>
            } @else {
              <app-icon name="eye" />
              <span class="list__main" i18n="@@group.who.viewer">Stai solo guardando</span>
            }
            <span class="list__aside" i18n="@@group.who.change">Cambia</span>
          </a>
        </li>
        <li>
          <a class="list__item list__button" routerLink="/membri">
            <app-icon name="group" />
            <span class="list__main" i18n="@@group.members">Membri</span>
            <span class="list__aside">{{ session.activeMembers().length }}</span>
            <app-icon name="chevronRight" />
          </a>
        </li>
        @if (!session.readOnly()) {
          <li>
            @if (offline()) {
              <button type="button" class="list__item list__button" disabled>
                <app-icon name="upload" />
                <span class="list__main" i18n="@@group.import.title">Importa da Tricount</span>
                <span class="list__aside" i18n="@@group.import.needsNetwork">serve la rete</span>
              </button>
            } @else {
              <a class="list__item list__button" routerLink="/importa">
                <app-icon name="upload" />
                <span class="list__main" i18n="@@group.import.title">Importa da Tricount</span>
                <app-icon name="chevronRight" />
              </a>
            }
          </li>
        }
      </ul>
    </section>

    <section class="card stack">
      <h2 class="card__title" i18n="@@group.export.title">Esporta</h2>
      <p class="muted" i18n="@@group.export.intro">Il JSON dei movimenti è nel formato di Tricount e si può reimportare.</p>
      <div class="export-grid">
        @for (row of exportRows; track row.label) {
          <span class="export-grid__label">{{ row.label }}</span>
          @for (k of row.kinds; track k.kind) {
            <button
              type="button"
              class="btn btn--small btn--ghost"
              [attr.aria-label]="row.label + ' ' + k.format"
              [disabled]="!!exports.busy() || offline()"
              (click)="exports.download(k.kind)"
            >
              <app-icon name="download" /> {{ k.format }}
            </button>
          }
        }
      </div>
      @if (offline()) {
        <p class="muted small" role="note" i18n="@@group.export.offline">Sei offline: per esportare serve la rete.</p>
      }
    </section>

    <section class="card stack">
      <h2 class="card__title" i18n="@@group.appearance.title">Aspetto</h2>
      <app-theme-picker />
    </section>

    <section class="card stack">
      <h2 class="card__title" i18n="@@group.devices.title">Gruppi su questo dispositivo</h2>
      <ul class="list">
        @for (g of devices.groups(); track g.groupId) {
          <li class="list__item">
            <span class="list__main">
              {{ g.name }}
              @if (g.groupId === session.group()?.groupId) {
                <span class="badge badge--primary" i18n="@@group.devices.badge.open">aperto</span>
              }
              @if (g.invalid) {
                <span class="badge badge--danger" i18n="@@group.devices.badge.invalid">link non valido</span>
              }
            </span>
            @if (g.groupId !== session.group()?.groupId) {
              <button type="button" class="btn btn--small btn--ghost" (click)="open(g.groupId)" i18n="@@group.devices.open">Apri</button>
            }
          </li>
        }
      </ul>
      <p class="muted small" i18n="@@group.devices.addHint">Per aggiungere un gruppo apri il suo link su questo dispositivo.</p>
      <p class="muted small" i18n="@@group.devices.offlineData">
        I dati dell'ultimo aggiornamento restano su questo dispositivo, per vederli anche senza rete, finché non rimuovi il gruppo.
      </p>
      <button type="button" class="btn btn--danger-ghost group-remove" (click)="removeCurrent()" i18n="@@group.devices.remove">
        <app-icon name="trash" /> Rimuovi questo gruppo dal dispositivo
      </button>
    </section>
  `,
})
export class GroupPage {
  protected readonly session = inject(GroupSession);
  protected readonly devices = inject(DeviceGroups);
  protected readonly exports = inject(Exports);
  private readonly toasts = inject(Toasts);
  private readonly confirm = inject(Confirm);
  private readonly router = inject(Router);
  private readonly outbox = inject(Outbox);
  protected readonly offline = inject(Connectivity).offline;

  protected readonly exportRows: { label: string; kinds: { kind: ExportKind; format: string }[] }[] = [
    { label: $localize`:@@group.export.entries:Movimenti`, kinds: [{ kind: 'entries.json', format: 'JSON' }, { kind: 'entries.csv', format: 'CSV' }] },
    { label: $localize`:@@group.export.audit:Storico`, kinds: [{ kind: 'audit.json', format: 'JSON' }, { kind: 'audit.csv', format: 'CSV' }] },
  ];
  protected readonly linkShown = signal(false);
  /** Il link si ricompone dal token salvato: solo su richiesta, mai nell'URL della pagina. */
  protected readonly link = computed(() => `${location.origin}/g#${this.session.group()?.token ?? ''}`);

  protected async share(): Promise<void> {
    const url = this.link();
    const title = `PandaCount · ${this.session.groupName()}`;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, url });
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
      }
    }
    this.linkShown.set(true);
    await this.copy();
  }

  protected copy(): Promise<void> {
    return copyLink(this.toasts, this.link(), $localize`:@@group.invite.copied:Link copiato negli appunti.`);
  }

  protected select(e: Event): void {
    (e.target as HTMLInputElement).select();
  }

  protected open(groupId: string): void {
    this.session.switchTo(groupId);
    const g = this.devices.groups().find((x) => x.groupId === groupId);
    void this.router.navigateByUrl(g?.invalid ? '/link-non-valido' : g?.whoChosen ? '/movimenti' : '/chi-sei');
  }

  protected async removeCurrent(): Promise<void> {
    const g = this.session.group();
    if (!g) return;
    // Movimenti scritti offline e non ancora inviati: esistono solo qui, lo si dice prima di eliminarli.
    const pending = this.outbox.forGroup(g.groupId).length;
    const ok = await this.confirm.ask({
      title: $localize`:@@group.remove.confirmTitle:Rimuovere «${g.name}:name:» da questo dispositivo?`,
      message:
        $localize`:@@group.remove.confirmMessage:I dati salvati su questo dispositivo vengono eliminati. Il gruppo e i suoi dati restano sul server: per rientrare servirà di nuovo il link.` +
        (pending ? ' ' + pendingLostWarning(pending) : ''),
      confirmLabel: $localize`:@@group.remove.confirmLabel:Rimuovi`,
      danger: true,
    });
    if (!ok) return;
    await this.outbox.clearGroup(g.groupId);
    this.devices.remove(g.groupId);
    const next = this.devices.active();
    if (next) {
      this.session.switchTo(next.groupId);
      void this.router.navigateByUrl('/movimenti');
    } else void this.router.navigateByUrl('/');
  }
}
