import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { PENDING_LINK } from '../app.config';
import { parsePastedLink } from '../core/device-groups';
import { inputValue } from '../core/ui';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';
import { ThemePicker } from '../shared/theme-picker';

@Component({
  selector: 'app-welcome',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Logo, ThemePicker, RouterLink, Icon],
  template: `
    <main class="center-page">
      <div class="hero">
        <app-logo />
        <h1 class="hero__title">PandaCount</h1>
        <p class="hero__lead">Le spese del gruppo, divise senza pensieri.</p>
      </div>
      <section class="card stack">
        <h2 class="card__title">Come si entra</h2>
        <p>
          Apri il <strong>link del gruppo</strong> che ti hanno mandato: l'indirizzo finisce con
          <code>/g#…</code>. Non servono account né password.
        </p>
        <p class="muted">Il link resta salvato solo su questo dispositivo. Se hai più gruppi, li ritrovi tutti qui.</p>
      </section>
      <section class="card stack">
        <h2 class="card__title">Hai già il link?</h2>
        <p class="muted">
          Se usi PandaCount come app installata (per esempio su iPhone), il link aperto nel browser non arriva qui:
          copialo e incollalo.
        </p>
        <form class="form" novalidate (submit)="open($event)">
          <label class="field">
            <span class="field__label">Incolla il link del gruppo</span>
            <input
              class="input"
              type="text"
              inputmode="url"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="https://…/g#…"
              [value]="text()"
              (input)="text.set(value($event)); error.set('')"
              [attr.aria-invalid]="!!error()"
              aria-describedby="paste-help"
            />
            <span id="paste-help" class="field__help" [class.field__help--error]="!!error()">
              {{ error() || "L'indirizzo intero o solo la parte dopo il #. Va bene anche il tuo link personale." }}
            </span>
          </label>
          <button type="submit" class="btn btn--primary">Apri il gruppo <app-icon name="arrowRight" /></button>
        </form>
      </section>
      <div class="center-page__footer">
        <app-theme-picker />
        <a class="link-muted" routerLink="/admin">Amministrazione</a>
      </div>
    </main>
  `,
})
export class WelcomePage {
  private readonly pending = inject(PENDING_LINK);
  private readonly router = inject(Router);
  protected readonly text = signal('');
  protected readonly error = signal('');
  protected readonly value = inputValue;

  /** Il token passa dalla memoria (PendingLink) alla pagina /g, che lo verifica: mai in un URL. */
  protected open(e: Event): void {
    e.preventDefault();
    const link = parsePastedLink(this.text());
    if (!link) {
      this.error.set('Incolla il link del gruppo.');
      return;
    }
    if (!link.token) {
      this.error.set('Questo non sembra un link di PandaCount: deve finire con /g# seguito da una lunga sequenza di caratteri.');
      return;
    }
    this.text.set('');
    this.pending.put(link);
    void this.router.navigateByUrl('/g');
  }
}
