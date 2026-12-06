import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { GroupApi, unwrap } from '../core/api';
import { Connectivity } from '../core/connectivity';
import { GroupSession } from '../core/session';
import { OFFLINE_HINT, Toasts, inputValue } from '../core/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';

/** "Chi sei?": il membro scelto va nell'header X-PandaCount-Member (non è un'identità verificata). */
@Component({
  selector: 'app-who',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Avatar, Icon],
  template: `
    <div class="page__head">
      <h1 class="page__title">Chi sei?</h1>
      <p class="muted">
        Scegli il tuo nome in <strong>{{ session.groupName() }}</strong>: le modifiche che fai compariranno con il tuo nome
        nello storico. Puoi cambiarlo quando vuoi.
      </p>
    </div>

    @if (session.activeMembers().length) {
      <ul class="who-grid" aria-label="Membri del gruppo">
        @for (m of session.activeMembers(); track m.id) {
          <li>
            <button
              type="button"
              class="who-card"
              [attr.aria-pressed]="session.memberId() === m.id"
              (click)="choose(m.id)"
            >
              <app-avatar [name]="m.name" [id]="m.id" size="lg" />
              <span class="who-card__name">{{ m.name }}</span>
            </button>
          </li>
        }
      </ul>
    } @else if (session.me()) {
      <p class="card muted">Il gruppo non ha ancora membri. Aggiungi il tuo nome, oppure importa i movimenti da Tricount.</p>
    }

    @if (!session.readOnly()) {
      <form class="card inline-form" (submit)="add($event)">
        <label class="field field--grow">
          <span class="field__label">Non ci sei? Aggiungi il tuo nome</span>
          <input class="input" maxlength="100" autocomplete="given-name" [value]="newName()" (input)="newName.set(value($event))" />
        </label>
        <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy() || offline()">
          <app-icon name="plus" /> Aggiungi
        </button>
      </form>
      @if (offline()) {
        <p class="muted small" role="note">{{ offlineHint }}</p>
      }
    }

    <button type="button" class="btn btn--ghost btn--block" [attr.aria-pressed]="session.group()?.whoChosen && !session.memberId()" (click)="choose(null)">
      <app-icon name="eye" /> Sto solo guardando
    </button>
  `,
})
export class WhoPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);
  protected readonly newName = signal('');
  protected readonly busy = signal(false);
  protected readonly value = inputValue;
  protected readonly offline = inject(Connectivity).offline;
  protected readonly offlineHint = OFFLINE_HINT;

  protected choose(memberId: string | null): void {
    this.session.chooseMember(memberId);
    void this.router.navigateByUrl('/movimenti');
  }

  protected async add(e: Event): Promise<void> {
    e.preventDefault();
    const name = this.newName().trim();
    if (!name) return;
    this.busy.set(true);
    try {
      const m = await unwrap(this.api.client.POST('/api/members', { body: { name } }));
      await this.session.reloadMembers();
      this.newName.set('');
      this.choose(m.id);
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.busy.set(false);
    }
  }
}
