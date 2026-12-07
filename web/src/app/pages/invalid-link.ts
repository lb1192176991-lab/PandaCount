import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { DeviceGroups } from '../core/group/device-groups';
import { GroupSession } from '../core/group/session';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';

/** 401 su un gruppo salvato: il link è stato revocato (rotazione) o il gruppo cancellato. */
@Component({
  selector: 'app-invalid-link',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Logo, Icon, RouterLink],
  template: `
    <main class="center-page">
      <div class="hero"><app-logo /></div>
      <section class="card stack" role="alert">
        <h1 class="card__title" i18n="@@invalidLink.title"><app-icon name="alert" /> Link non valido o revocato</h1>
        @if (group(); as g) {
          <p i18n="@@invalidLink.text">
            Il link salvato per <strong>{{ g.name }}</strong> non funziona più: forse è stato rigenerato o il gruppo è stato
            eliminato. Chiedi il link nuovo a chi gestisce il gruppo e aprilo su questo dispositivo.
          </p>
          <button type="button" class="btn btn--danger" (click)="remove(g.groupId)" i18n="@@invalidLink.remove">
            <app-icon name="trash" /> Rimuovi «{{ g.name }}» dal dispositivo
          </button>
        } @else {
          <p i18n="@@invalidLink.noGroup">Nessun gruppo da mostrare.</p>
        }
      </section>
      @if (others().length) {
        <section class="card stack">
          <h2 class="card__title" i18n="@@invalidLink.others">Altri gruppi su questo dispositivo</h2>
          <ul class="list">
            @for (o of others(); track o.groupId) {
              <li>
                <button type="button" class="list__item list__button" (click)="open(o.groupId)">
                  <span class="list__main">{{ o.name }}</span>
                  <app-icon name="chevronRight" />
                </button>
              </li>
            }
          </ul>
        </section>
      }
      <div class="center-page__footer"><a class="link-muted" routerLink="/" i18n="@@invalidLink.backHome">Torna all'inizio</a></div>
    </main>
  `,
})
export class InvalidLinkPage {
  private readonly devices = inject(DeviceGroups);
  private readonly session = inject(GroupSession);
  private readonly router = inject(Router);
  protected readonly group = computed(() => {
    const a = this.devices.active();
    return a?.invalid ? a : (this.devices.groups().find((g) => g.invalid) ?? null);
  });
  protected readonly others = computed(() => this.devices.groups().filter((g) => !g.invalid));

  protected remove(groupId: string): void {
    this.devices.remove(groupId);
    void this.router.navigateByUrl(this.devices.groups().length ? '/movimenti' : '/');
  }

  protected open(groupId: string): void {
    this.session.switchTo(groupId);
    void this.router.navigateByUrl('/movimenti');
  }
}
