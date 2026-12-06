import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { type Passkey, Passkeys, SUPPORT_MESSAGE } from '../core/passkeys';
import { GroupSession } from '../core/session';
import { Confirm, Toasts, inputValue } from '../core/ui';
import { Icon } from './icon';
import { DateTimePipe } from './pipes';

/**
 * Passkey del nome scelto su questo dispositivo: "Proteggi il mio nome con una passkey" se non è protetto,
 * altrimenti l'elenco delle passkey con aggiunta e rimozione. Se il server non ha le passkey configurate
 * non propone nulla (al più una riga di spiegazione, con showUnavailable).
 */
@Component({
  selector: 'app-passkey-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, DateTimePipe],
  template: `
    @if (session.self(); as me) {
      @if (passkeys.isProtected(me.id)) {
        <section class="card stack" aria-labelledby="passkey-title">
          <h2 class="card__title" id="passkey-title"><app-icon name="lock" /> Nome protetto</h2>
          <p class="muted">
            Il nome <strong>{{ me.name }}</strong> è protetto da una passkey: su un altro dispositivo, per usarlo, servirà la passkey.
            Nello storico le modifiche fatte con questo nome compaiono come verificate.
          </p>
          <ul class="list">
            @for (p of passkeys.mine(); track p.id) {
              <li class="list__item">
                <app-icon name="lock" />
                <span class="list__main">
                  {{ p.name }}
                  <span class="passkey__meta">aggiunta il {{ p.createdAt | dateTime }}{{ p.isBackedUp ? ' · sincronizzata' : '' }}</span>
                </span>
                @if (!session.readOnly()) {
                  <button
                    type="button"
                    class="btn btn--small btn--ghost"
                    [attr.aria-label]="'Rimuovi la passkey ' + p.name"
                    [disabled]="busy()"
                    (click)="remove(p, me.name)"
                  >
                    <app-icon name="trash" />
                  </button>
                }
              </li>
            }
          </ul>
          @if (!session.readOnly()) {
            @if (passkeys.usable()) {
              <form class="inline-form" (submit)="add($event, me.id)">
                <label class="field field--grow">
                  <span class="field__label">Un'altra passkey (es. per un secondo dispositivo)</span>
                  <input class="input" maxlength="60" placeholder="Nome, es. Portatile" [value]="name()" (input)="name.set(value($event))" />
                </label>
                <button type="submit" class="btn btn--ghost" [disabled]="busy()"><app-icon name="plus" /> Aggiungi passkey</button>
              </form>
            }
            <button type="button" class="btn btn--ghost" [disabled]="busy()" (click)="logout(me.name)">
              Togli la verifica da questo dispositivo
            </button>
          }
          @if (error()) {
            <p class="banner banner--danger" role="alert">{{ error() }}</p>
          }
        </section>
      } @else if (passkeys.enabled() && !session.readOnly()) {
        <section class="card stack" aria-labelledby="passkey-title">
          <h2 class="card__title" id="passkey-title"><app-icon name="lock" /> Proteggi il tuo nome</h2>
          @if (passkeys.support === 'ok') {
            <p class="muted">
              Con una passkey (impronta, volto o PIN del dispositivo) il nome <strong>{{ me.name }}</strong> si può usare solo con la passkey,
              anche da chi ha il link. La passkey si sincronizza tra i dispositivi dello stesso account (Google, iCloud...).
            </p>
            <form class="inline-form" (submit)="add($event, me.id)">
              <label class="field field--grow">
                <span class="field__label">Nome della passkey (facoltativo)</span>
                <input class="input" maxlength="60" placeholder="Es. Telefono" [value]="name()" (input)="name.set(value($event))" />
              </label>
              <button type="submit" class="btn btn--primary" [disabled]="busy()"><app-icon name="lock" /> Proteggi il mio nome con una passkey</button>
            </form>
            <p class="muted small">
              È facoltativo. Senza più nessuna passkey a disposizione, il nome si sblocca solo dall'amministrazione del server.
            </p>
          } @else {
            <p class="muted">{{ supportMessage }}</p>
          }
          @if (error()) {
            <p class="banner banner--danger" role="alert">{{ error() }}</p>
          }
        </section>
      } @else if (showUnavailable() && !passkeys.enabled()) {
        <p class="muted small">La protezione dei nomi con passkey non è attiva su questo server.</p>
      }
    }
  `,
})
export class PasskeyPanel {
  protected readonly session = inject(GroupSession);
  protected readonly passkeys = inject(Passkeys);
  private readonly toasts = inject(Toasts);
  private readonly confirm = inject(Confirm);
  protected readonly value = inputValue;

  /** Mostra una riga di spiegazione anche quando il server non ha le passkey configurate. */
  readonly showUnavailable = input(false);

  protected readonly name = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly supportMessage = this.passkeys.support === 'ok' ? '' : SUPPORT_MESSAGE[this.passkeys.support];

  private async run(action: () => Promise<void>, ok: string): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      await action();
      this.session.changed();
      this.toasts.show(ok, 'success');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Qualcosa è andato storto.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async add(e: Event, memberId: string): Promise<void> {
    e.preventDefault();
    const first = !this.passkeys.isProtected(memberId);
    await this.run(
      async () => {
        await this.passkeys.register(memberId, this.name());
        this.name.set('');
      },
      first ? 'Nome protetto: da adesso si usa solo con la passkey.' : 'Passkey aggiunta.',
    );
  }

  protected async remove(p: Passkey, memberName: string): Promise<void> {
    const last = this.passkeys.mine().length === 1;
    const ok = await this.confirm.ask({
      title: `Rimuovere la passkey «${p.name}»?`,
      message: last
        ? `È l'ultima: il nome «${memberName}» non sarà più protetto e chiunque abbia il link potrà sceglierlo.`
        : 'Con questa passkey non si potrà più usare il nome. Le altre passkey restano valide.',
      confirmLabel: 'Rimuovi',
      danger: true,
    });
    if (ok) await this.run(() => this.passkeys.remove(p.id), last ? 'Passkey rimossa: il nome non è più protetto.' : 'Passkey rimossa.');
  }

  protected async logout(memberName: string): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Togliere la verifica da questo dispositivo?',
      message: `Il nome «${memberName}» resta protetto. Per usarlo di nuovo qui servirà la passkey.`,
      confirmLabel: 'Togli la verifica',
    });
    if (ok) await this.run(() => this.passkeys.logout(), 'Verifica tolta da questo dispositivo.');
  }
}
