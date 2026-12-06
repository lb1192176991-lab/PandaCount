import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Logo } from '../shared/logo';
import { ThemePicker } from '../shared/theme-picker';

@Component({
  selector: 'app-welcome',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Logo, ThemePicker, RouterLink],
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
      <div class="center-page__footer">
        <app-theme-picker />
        <a class="link-muted" routerLink="/admin">Amministrazione</a>
      </div>
    </main>
  `,
})
export class WelcomePage {}
