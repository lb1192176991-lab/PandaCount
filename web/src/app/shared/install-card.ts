import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { InstallPrompt } from '../core/pwa/install-prompt';
import { Icon } from './icon';

/** Invito a installare l'app: pulsante dove il browser lo permette, istruzioni su iPhone e iPad. */
@Component({
  selector: 'app-install-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    @if (install.mode(); as mode) {
      <section class="card stack install" aria-labelledby="install-title">
        <h2 class="card__title" id="install-title">Installa PandaCount</h2>
        @if (mode === 'prompt') {
          <p class="muted">Si apre come le altre app e i dati dell'ultimo aggiornamento si vedono anche senza rete.</p>
        } @else {
          <p class="muted">
            Per avere PandaCount tra le app: tocca <strong>Condividi</strong> <app-icon name="share" /> nella barra del browser, poi
            <strong>Aggiungi alla schermata Home</strong>.
          </p>
        }
        <div class="row">
          @if (mode === 'prompt') {
            <button type="button" class="btn btn--small btn--primary" (click)="install.install()"><app-icon name="download" /> Installa</button>
          }
          <button type="button" class="btn btn--small btn--ghost" (click)="install.dismiss()">Non ora</button>
        </div>
      </section>
    }
  `,
})
export class InstallCard {
  protected readonly install = inject(InstallPrompt);
}
