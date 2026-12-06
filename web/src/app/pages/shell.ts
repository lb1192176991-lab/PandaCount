import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { DeviceGroups } from '../core/device-groups';
import { Passkeys } from '../core/passkeys';
import { GroupSession } from '../core/session';
import { Avatar } from '../shared/avatar';
import { Icon, type IconName } from '../shared/icon';
import { Logo } from '../shared/logo';

/** Cornice delle pagine di un gruppo: intestazione con selettore dei gruppi, navigazione in basso. */
@Component({
  selector: 'app-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, Icon, Avatar, Logo],
  template: `
    <a class="skip-link" href="#contenuto">Vai al contenuto</a>
    <header class="topbar">
      <div class="topbar__inner">
        <button type="button" class="group-switch" popovertarget="groups-menu" aria-haspopup="true">
          <app-logo />
          <span class="group-switch__name">{{ session.groupName() || 'Gruppo' }}</span>
          <app-icon name="chevronDown" />
        </button>
        <div id="groups-menu" class="menu" popover #menu>
          <p class="menu__label">Gruppi su questo dispositivo</p>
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
                    <span class="badge badge--danger">link non valido</span>
                  } @else if (g.isArchived) {
                    <span class="badge">archiviato</span>
                  }
                  @if (g.groupId === session.group()?.groupId) {
                    <app-icon name="check" />
                  }
                </button>
              </li>
            }
          </ul>
          <p class="menu__hint">Per aggiungere un gruppo apri il suo link su questo dispositivo.</p>
        </div>

        <nav class="topnav" aria-label="Sezioni">
          @for (n of nav; track n.path) {
            <a class="topnav__link" [routerLink]="n.path" routerLinkActive="is-active" ariaCurrentWhenActive="page">{{ n.label }}</a>
          }
        </nav>

        <a class="who-chip" routerLink="/chi-sei" [attr.aria-label]="whoLabel()">
          @if (session.self(); as me) {
            <app-avatar [name]="me.name" [id]="me.id" size="sm" />
            <span class="who-chip__name">{{ me.name }}</span>
            @if (passkeys.isProtected(me.id)) {
              <app-icon name="lock" />
            }
          } @else {
            <app-icon name="eye" />
            <span class="who-chip__name">Ospite</span>
          }
        </a>
      </div>
    </header>

    @if (session.readOnly()) {
      <div class="banner banner--warning" role="status">
        <app-icon name="lock" />
        <span><strong>Gruppo archiviato</strong>: sola lettura, non si possono fare modifiche.</span>
      </div>
    }

    <main id="contenuto" class="page" tabindex="-1">
      <router-outlet />
    </main>

    <nav class="tabbar" aria-label="Sezioni">
      @for (n of nav; track n.path) {
        <a class="tabbar__link" [routerLink]="n.path" routerLinkActive="is-active" ariaCurrentWhenActive="page">
          <app-icon [name]="n.icon" />
          <span>{{ n.label }}</span>
        </a>
      }
    </nav>
  `,
})
export class GroupShell {
  protected readonly session = inject(GroupSession);
  protected readonly devices = inject(DeviceGroups);
  protected readonly passkeys = inject(Passkeys);
  private readonly router = inject(Router);

  protected readonly nav: { path: string; label: string; icon: IconName }[] = [
    { path: '/movimenti', label: 'Movimenti', icon: 'receipt' },
    { path: '/saldi', label: 'Saldi', icon: 'scale' },
    { path: '/attivita', label: 'Attività', icon: 'clock' },
    { path: '/gruppo', label: 'Gruppo', icon: 'group' },
  ];

  protected readonly whoLabel = computed(() => {
    const me = this.session.self();
    if (!me) return 'Stai solo guardando. Scegli chi sei';
    return this.passkeys.isProtected(me.id) ? `Sei ${me.name}, nome protetto da una passkey. Cambia` : `Sei ${me.name}. Cambia`;
  });

  protected switchTo(groupId: string): void {
    if (groupId === this.session.group()?.groupId) return;
    const target = this.devices.groups().find((g) => g.groupId === groupId);
    this.session.switchTo(groupId);
    void this.router.navigateByUrl(target?.invalid ? '/link-non-valido' : target?.whoChosen ? '/movimenti' : '/chi-sei');
  }
}
