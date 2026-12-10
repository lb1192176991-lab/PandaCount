import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Connectivity } from '../core/http/connectivity';
import { DeviceGroups } from '../core/group/device-groups';
import { OfflineSync } from '../core/offline/offline-sync';
import { GroupSession } from '../core/group/session';
import { Avatar } from '../shared/avatar';
import { Icon, type IconName } from '../shared/icon';
import { Logo } from '../shared/logo';
import { OutboxStatus } from '../shared/outbox-status';
import { NewsBadge } from '../shared/news-badge';
import { News, newsLinkLabel } from '../core/audit/news';
import { DateTimePipe } from '../shared/pipes';

/** Cornice delle pagine di un gruppo: intestazione con selettore dei gruppi, navigazione in basso. */
@Component({
  selector: 'app-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, Icon, Avatar, Logo, DateTimePipe, OutboxStatus, NewsBadge],
  template: `
    <a class="skip-link" href="#contenuto" i18n="@@shell.skipLink">Vai al contenuto</a>
    <header class="topbar">
      <div class="topbar__inner">
        <button type="button" class="group-switch" popovertarget="groups-menu" aria-haspopup="true">
          <app-logo />
          <span class="group-switch__name">{{ session.groupName() || groupFallback }}</span>
          <app-icon name="chevronDown" />
        </button>
        <div id="groups-menu" class="menu" popover #menu>
          <p class="menu__label" i18n="@@shell.menu.label">Gruppi su questo dispositivo</p>
          <ul class="menu__list">
            @for (g of devices.groups(); track g.groupId) {
              <li>
                <button
                  type="button"
                  class="menu__item"
                  [attr.aria-current]="g.groupId === session.group()?.groupId ? 'true' : null"
                  (click)="switchTo(g.groupId); menu.hidePopover()"
                >
                  <span class="menu__item-name">{{ g.name }}</span>
                  @if (g.invalid) {
                    <span class="badge badge--danger" i18n="@@shell.menu.invalid">link non valido</span>
                  } @else if (g.isArchived) {
                    <span class="badge" i18n="@@shell.menu.archived">archiviato</span>
                  }
                  @if (g.groupId === session.group()?.groupId) {
                    <app-icon name="check" />
                  }
                </button>
              </li>
            }
          </ul>
          <p class="menu__hint" i18n="@@shell.menu.hint">Per aggiungere un gruppo apri il suo link su questo dispositivo.</p>
        </div>

        <nav class="topnav" aria-label="Sezioni" i18n-aria-label="@@shell.nav.ariaLabel">
          @for (n of nav; track n.path) {
            <a class="topnav__link" [routerLink]="n.path" routerLinkActive="is-active" ariaCurrentWhenActive="page" [attr.aria-label]="newsLabel(n.path, n.label)">
              {{ n.label }}
              @if (n.path === '/attivita') {
                <app-news-badge />
              }
            </a>
          }
        </nav>

        <a class="who-chip" routerLink="/chi-sei" [class.who-chip--member]="!!session.self()" [attr.aria-label]="whoLabel()">
          @if (session.self(); as me) {
            <app-avatar [name]="me.name" [id]="me.id" size="sm" />
            <span class="who-chip__name">{{ me.name }}</span>
            @if (me.isProtected) {
              <app-icon name="lock" />
            }
          } @else {
            <app-icon name="eye" />
            <span class="who-chip__name" i18n="@@shell.guest">Ospite</span>
          }
        </a>
      </div>
    </header>

    @if (session.readOnly()) {
      <div class="banner banner--warning" role="status">
        <app-icon name="lock" />
        <span i18n="@@shell.readOnly"><strong>Gruppo archiviato</strong>: sola lettura, non si possono fare modifiche.</span>
      </div>
    }

    @if (session.offline()) {
      <div id="offline-banner" class="banner banner--warning banner--offline" role="status">
        <app-icon name="offline" />
        <span i18n="@@shell.offline">
          <strong>Sei offline</strong>:
          @if (sync.syncedAt(); as at) {
            vedi i dati salvati su questo dispositivo. Aggiornato il {{ at | dateTime }}.
          } @else {
            su questo dispositivo non ci sono ancora dati salvati.
          }
          Puoi aggiungere movimenti: partono quando torna la rete. Le altre modifiche si possono fare quando torna la rete.
        </span>
        <button type="button" class="btn btn--small btn--ghost" (click)="connectivity.askRetry()" i18n="@@shell.offline.refresh">Aggiorna</button>
      </div>
    }

    <app-outbox-status />

    <main id="contenuto" class="page" tabindex="-1">
      <router-outlet />
    </main>

    <nav class="tabbar" aria-label="Sezioni" i18n-aria-label="@@shell.nav.ariaLabel">
      @for (n of nav; track n.path) {
        <a class="tabbar__link" [routerLink]="n.path" routerLinkActive="is-active" ariaCurrentWhenActive="page" [attr.aria-label]="newsLabel(n.path, n.label)">
          <app-icon [name]="n.icon" />
          <span>{{ n.label }}</span>
          @if (n.path === '/attivita') {
            <app-news-badge />
          }
        </a>
      }
    </nav>
  `,
})
export class GroupShell {
  protected readonly session = inject(GroupSession);
  protected readonly devices = inject(DeviceGroups);
  private readonly router = inject(Router);
  protected readonly connectivity = inject(Connectivity);
  /** Tiene aggiornati i dati per l'uso offline finché si è dentro un gruppo. */
  protected readonly sync = inject(OfflineSync);

  /** Nome mostrato se il gruppo non ha ancora un nome (stesso testo della voce di navigazione). */
  protected readonly groupFallback = $localize`:@@shell.nav.group:Gruppo`;

  protected readonly nav: { path: string; label: string; icon: IconName }[] = [
    { path: '/movimenti', label: $localize`:@@shell.nav.entries:Movimenti`, icon: 'receipt' },
    { path: '/saldi', label: $localize`:@@shell.nav.balances:Saldi`, icon: 'scale' },
    { path: '/attivita', label: $localize`:@@shell.nav.activity:Attività`, icon: 'clock' },
    { path: '/gruppo', label: this.groupFallback, icon: 'group' },
  ];

  protected readonly whoLabel = computed(() => {
    const me = this.session.self();
    if (!me) return $localize`:@@shell.who.guest.ariaLabel:Stai solo guardando. Scegli chi sei`;
    return me.isProtected
      ? $localize`:@@shell.who.protected.ariaLabel:Sei ${me.name}:name:, nome protetto. Cambia`
      : $localize`:@@shell.who.ariaLabel:Sei ${me.name}:name:. Cambia`;
  });

  private readonly news = inject(News);

  /** «Attività, 3 novità» per i lettori di schermo; il badge accanto è solo visivo. */
  protected newsLabel(path: string, label: string): string | null {
    return path === '/attivita' ? newsLinkLabel(label, this.news.count(), this.news.partial()) : null;
  }

  protected switchTo(groupId: string): void {
    if (groupId === this.session.group()?.groupId) return;
    const target = this.devices.groups().find((g) => g.groupId === groupId);
    this.session.switchTo(groupId);
    void this.router.navigateByUrl(target?.invalid ? '/link-non-valido' : target?.whoChosen ? '/movimenti' : '/chi-sei');
  }
}
