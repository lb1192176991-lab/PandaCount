import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { GroupApi, type Member, unwrap } from '../core/api';
import { Passkeys, SUPPORT_MESSAGE } from '../core/passkeys';
import { GroupSession } from '../core/session';
import { Toasts, inputValue } from '../core/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { PasskeyPanel } from '../shared/passkey-panel';

/**
 * "Chi sei?": il membro scelto va nell'header X-PandaCount-Member. Non è un'identità verificata, tranne per
 * i nomi protetti da una passkey: quelli si scelgono solo dopo la verifica con la passkey.
 */
@Component({
  selector: 'app-who',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Avatar, Icon, PasskeyPanel],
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
              [disabled]="verifying() !== null"
              (click)="pick(m)"
            >
              <app-avatar [name]="m.name" [id]="m.id" size="lg" />
              <span class="who-card__name">{{ m.name }}</span>
              @if (passkeys.isProtected(m.id)) {
                <span class="badge badge--protected"><app-icon name="lock" /> protetto</span>
              }
            </button>
          </li>
        }
      </ul>
      @if (hasProtected()) {
        <p class="muted small">I nomi con il lucchetto sono protetti da una passkey: per sceglierli serve la passkey.</p>
      }
      @if (verifying(); as v) {
        <p class="muted" role="status">Verifica della passkey di <strong>{{ v }}</strong> in corso…</p>
      }
      @if (passkeyError()) {
        <p class="banner banner--danger" role="alert">{{ passkeyError() }}</p>
      }
    } @else if (session.me()) {
      <p class="card muted">Il gruppo non ha ancora membri. Aggiungi il tuo nome, oppure importa i movimenti da Tricount.</p>
    }

    @if (!session.readOnly()) {
      <form class="card inline-form" (submit)="add($event)">
        <label class="field field--grow">
          <span class="field__label">Non ci sei? Aggiungi il tuo nome</span>
          <input class="input" maxlength="100" autocomplete="given-name" [value]="newName()" (input)="newName.set(value($event))" />
        </label>
        <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy()">
          <app-icon name="plus" /> Aggiungi
        </button>
      </form>
    }

    <button type="button" class="btn btn--ghost btn--block" [attr.aria-pressed]="session.group()?.whoChosen && !session.memberId()" (click)="choose(null)">
      <app-icon name="eye" /> Sto solo guardando
    </button>

    <app-passkey-panel />
  `,
})
export class WhoPage {
  protected readonly session = inject(GroupSession);
  protected readonly passkeys = inject(Passkeys);
  private readonly api = inject(GroupApi);
  private readonly router = inject(Router);
  private readonly toasts = inject(Toasts);
  protected readonly newName = signal('');
  protected readonly busy = signal(false);
  protected readonly value = inputValue;
  /** Nome del membro di cui si sta verificando la passkey. */
  protected readonly verifying = signal<string | null>(null);
  protected readonly passkeyError = signal('');
  protected readonly hasProtected = computed(() => this.session.activeMembers().some((m) => this.passkeys.isProtected(m.id)));

  /** Un nome protetto si sceglie solo dopo la verifica con la passkey (se su questo dispositivo non è già fatta). */
  protected async pick(m: Member): Promise<void> {
    this.passkeyError.set('');
    if (this.passkeys.canUse(m.id)) return this.choose(m.id);
    if (this.session.readOnly()) {
      this.passkeyError.set(`Il nome «${m.name}» è protetto da una passkey e il gruppo è archiviato: qui si può solo guardare.`);
      return;
    }
    if (!this.passkeys.enabled()) {
      this.passkeyError.set(`Il nome «${m.name}» è protetto da una passkey, ma su questo server le passkey non sono più attive.`);
      return;
    }
    if (this.passkeys.support !== 'ok') {
      this.passkeyError.set(`Il nome «${m.name}» è protetto da una passkey. ${SUPPORT_MESSAGE[this.passkeys.support]}`);
      return;
    }
    this.verifying.set(m.name);
    try {
      await this.passkeys.login(m.id);
      this.choose(m.id);
    } catch (e) {
      // Nel frattempo le passkey possono essere state azzerate: lo stato aggiornato toglie il lucchetto.
      await this.passkeys.refresh().catch(() => undefined);
      this.passkeyError.set(e instanceof Error ? e.message : 'Verifica non riuscita.');
    } finally {
      this.verifying.set(null);
    }
  }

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
