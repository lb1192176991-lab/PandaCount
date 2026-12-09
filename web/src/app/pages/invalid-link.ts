import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { DeviceGroups } from '../core/group/device-groups';
import { GroupSession } from '../core/group/session';
import { saveBlob } from '../core/http/download';
import { Outbox } from '../core/offline/outbox';
import { pendingAsImportRows, pendingLostWarning } from '../core/offline/pending-entry';
import { Confirm } from '../core/ui/ui';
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
          @if (pending().length; as n) {
            <div class="banner banner--warning" role="note" data-testid="invalid-link-pending">
              <app-icon name="alert" />
              <span i18n="@@invalidLink.pending">
                {n, plural, =1 {Su questo dispositivo c'è <strong>1 movimento non ancora inviato</strong> a questo gruppo: non è perso, aprendo qui il link nuovo parte da solo.} other {Su questo dispositivo ci sono <strong>{{ n }} movimenti non ancora inviati</strong> a questo gruppo: non sono persi, aprendo qui il link nuovo partono da soli.}}
                Se il gruppo non esiste più puoi scaricarli: il file si importa in un altro gruppo (pagina Importa).
              </span>
            </div>
            <button type="button" class="btn btn--ghost" (click)="download(g.groupId, g.name)" i18n="@@invalidLink.download">
              <app-icon name="download" /> Scarica i movimenti non inviati
            </button>
          }
          <button type="button" class="btn btn--danger" (click)="remove(g.groupId, g.name)" i18n="@@invalidLink.remove">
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
  private readonly outbox = inject(Outbox);
  private readonly confirm = inject(Confirm);
  protected readonly group = computed(() => {
    const a = this.devices.active();
    return a?.invalid ? a : (this.devices.groups().find((g) => g.invalid) ?? null);
  });
  protected readonly others = computed(() => this.devices.groups().filter((g) => !g.invalid));
  /** Movimenti scritti offline per questo gruppo e mai arrivati al server: non si eliminano senza dirlo. */
  protected readonly pending = computed(() => {
    const g = this.group();
    return g ? this.outbox.forGroup(g.groupId) : [];
  });

  protected async remove(groupId: string, name: string): Promise<void> {
    const n = this.pending().length;
    if (n) {
      const ok = await this.confirm.ask({
        title: $localize`:@@invalidLink.removeConfirm.title:Rimuovere «${name}:name:» dal dispositivo?`,
        message: pendingLostWarning(n),
        confirmLabel: $localize`:@@group.remove.confirmLabel:Rimuovi`,
        danger: true,
      });
      if (!ok) return;
      await this.outbox.clearGroup(groupId);
    }
    this.devices.remove(groupId);
    void this.router.navigateByUrl(this.devices.groups().length ? '/movimenti' : '/');
  }

  /** I movimenti non inviati in un file JSON nel formato dell'import (Tricount), con i nomi di allora. */
  protected download(groupId: string, name: string): void {
    const rows = pendingAsImportRows(this.outbox.forGroup(groupId), []);
    const safe = name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'gruppo';
    saveBlob(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), `pandacount-da-inviare-${safe}.json`);
  }

  protected open(groupId: string): void {
    this.session.switchTo(groupId);
    void this.router.navigateByUrl('/movimenti');
  }
}
