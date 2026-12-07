import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { GroupApi, type Member, unwrap } from '../core/http/api';
import { Connectivity } from '../core/http/connectivity';
import { canUseMember } from '../core/group/member-keys';
import { GroupSession } from '../core/group/session';
import { offlineHintText, Toasts, inputValue } from '../core/ui/ui';
import { Avatar } from '../shared/avatar';
import { Icon } from '../shared/icon';
import { NameProtection } from '../shared/name-protection';

/**
 * "Chi sei?": il membro scelto va nell'header X-PandaCount-Member. Non è un'identità verificata, tranne per i
 * nomi protetti: quelli si scelgono solo dai dispositivi che ne hanno la chiave.
 */
@Component({
  selector: 'app-who',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Avatar, Icon, NameProtection],
  template: `
    <div class="page__head">
      <h1 class="page__title" i18n="@@who.title">Chi sei?</h1>
      <p class="muted" i18n="@@who.intro">
        Scegli il tuo nome in <strong>{{ session.groupName() }}</strong>: le modifiche che fai compariranno con il tuo nome
        nello storico. Puoi cambiarlo quando vuoi.
      </p>
    </div>

    @if (notice()) {
      <p class="banner banner--warning" role="alert"><app-icon name="alert" /> <span>{{ notice() }}</span></p>
    }

    @if (session.activeMembers().length) {
      <ul class="who-grid" aria-label="Membri del gruppo" i18n-aria-label="@@who.members.ariaLabel">
        @for (m of session.activeMembers(); track m.id) {
          <li>
            <button
              type="button"
              class="who-card"
              [attr.aria-pressed]="session.memberId() === m.id"
              (click)="pick(m)"
            >
              <app-avatar [name]="m.name" [id]="m.id" size="lg" />
              <span class="who-card__name">{{ m.name }}</span>
              @if (m.isProtected) {
                <span class="badge badge--protected" i18n="@@who.protectedBadge"><app-icon name="lock" /> protetto</span>
              }
            </button>
          </li>
        }
      </ul>
      @if (blocked()) {
        <p class="banner banner--danger" role="alert"><app-icon name="lock" /> <span>{{ blocked() }}</span></p>
      } @else if (hasProtected()) {
        <p class="muted small" i18n="@@who.protectedHint">I nomi con il lucchetto sono protetti: si scelgono solo dai dispositivi che ne hanno la chiave.</p>
      }
    } @else if (session.me()) {
      <p class="card muted" i18n="@@who.noMembers">Il gruppo non ha ancora membri. Aggiungi il tuo nome, oppure importa i movimenti da Tricount.</p>
    }

    @if (!session.readOnly()) {
      <form class="card inline-form" (submit)="add($event)">
        <label class="field field--grow">
          <span class="field__label" i18n="@@who.add.label">Non ci sei? Aggiungi il tuo nome</span>
          <input class="input" maxlength="100" autocomplete="given-name" [value]="newName()" (input)="newName.set(value($event))" />
        </label>
        <button type="submit" class="btn btn--primary" [disabled]="!newName().trim() || busy() || offline()" i18n="@@who.add.submit">
          <app-icon name="plus" /> Aggiungi
        </button>
      </form>
      @if (offline()) {
        <p class="muted small" role="note">{{ offlineHint }}</p>
      }
    }

    <button type="button" class="btn btn--ghost btn--block" [attr.aria-pressed]="session.group()?.whoChosen && !session.memberId()" (click)="choose(null)" i18n="@@who.justWatching">
      <app-icon name="eye" /> Sto solo guardando
    </button>

    <app-name-protection />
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
  protected readonly offlineHint = offlineHintText();

  /** Perché si è tornati qui: nome rifiutato dal server, link personale non più valido, dispositivo tolto. */
  protected readonly notice = computed(() => {
    const rejected = this.session.whoRejected();
    if (!rejected) return this.session.whoNotice();
    // '—' = nome non noto: frase senza nome.
    const name = rejected.name;
    if (rejected.hadKey) {
      return name === '—'
        ? $localize`:@@who.rejected.keyLost.unnamed:Il nome che usavi non si può più usare da questo dispositivo: la protezione è stata azzerata o questo dispositivo è stato rimosso. Scegli di nuovo chi sei.`
        : $localize`:@@who.rejected.keyLost:Il nome «${name}:name:» non si può più usare da questo dispositivo: la protezione è stata azzerata o questo dispositivo è stato rimosso. Scegli di nuovo chi sei.`;
    }
    return name === '—'
      ? $localize`:@@who.rejected.protectedElsewhere.unnamed:Il nome che usavi adesso è protetto da un altro dispositivo: per usarlo qui aprilo dal link personale, oppure chiedi all'amministrazione di azzerarlo.`
      : $localize`:@@who.rejected.protectedElsewhere:Il nome «${name}:name:» adesso è protetto da un altro dispositivo: per usarlo qui aprilo dal link personale, oppure chiedi all'amministrazione di azzerarlo.`;
  });

  /** Messaggio per un nome protetto scelto da un dispositivo che non ne ha la chiave. */
  protected readonly blocked = signal('');
  protected readonly hasProtected = computed(() => this.session.activeMembers().some((m) => m.isProtected));

  /** Un nome protetto si sceglie solo se questo dispositivo ne ha la chiave. */
  protected pick(m: Member): void {
    if (canUseMember(this.session.group(), m)) {
      this.choose(m.id);
      return;
    }
    this.blocked.set(
      $localize`:@@who.blocked:Il nome «${m.name}:name:» è protetto: aprilo dal link personale o chiedi all'amministrazione di azzerarlo.`,
    );
  }

  protected choose(memberId: string | null): void {
    this.blocked.set('');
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
