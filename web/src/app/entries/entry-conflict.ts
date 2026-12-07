import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Icon } from '../shared/icon';

/** Avviso del form del movimento quando il salvataggio è stato rifiutato perché il movimento è cambiato (409). */
@Component({
  selector: 'app-entry-conflict',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: { class: 'contents' },
  template: `
    <div class="card stack conflict" role="alert">
      <p class="banner banner--danger">
        <app-icon name="alert" />
        <span i18n="@@entries.conflict.message">
          Qualcun altro ha modificato questo movimento mentre lo stavi modificando. Puoi ricaricarlo per vedere com'è adesso,
          oppure salvare la tua versione sopra la sua.
        </span>
      </p>
      <div class="row">
        <button type="button" class="btn btn--small btn--ghost" [disabled]="disabled()" (click)="reload.emit()" i18n="@@entries.conflict.reload">
          Ricarica (perdi le tue modifiche)
        </button>
        <button type="button" class="btn btn--small btn--danger-ghost" [disabled]="disabled()" (click)="overwrite.emit()" i18n="@@entries.conflict.overwrite">
          Sovrascrivi comunque
        </button>
      </div>
    </div>
  `,
})
export class EntryConflict {
  readonly disabled = input(false);
  /** «Ricarica»: rileggere il movimento com'è adesso, perdendo le modifiche. */
  readonly reload = output<void>();
  /** «Sovrascrivi comunque»: salvare questa versione sopra l'altra. */
  readonly overwrite = output<void>();
}
