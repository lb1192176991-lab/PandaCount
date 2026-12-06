import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { PENDING_LINK } from '../app.config';
import { ApiError, GroupApi, unwrap } from '../core/api';
import { DeviceGroups } from '../core/device-groups';
import { GroupSession } from '../core/session';
import { Icon } from '../shared/icon';
import { Logo } from '../shared/logo';

/**
 * Ingresso da /g#<token>. Il token è già stato tolto dalla barra in main.ts e tenuto in memoria:
 * qui si verifica con /api/me e solo se è valido si salva (con il nome del gruppo) in localStorage.
 */
@Component({
  selector: 'app-link-entry',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Logo, Icon, RouterLink],
  template: `
    <main class="center-page">
      <div class="hero">
        <app-logo />
      </div>
      @switch (state()) {
        @case ('loading') {
          <p class="card center" role="status">Apertura del gruppo…</p>
        }
        @case ('invalid') {
          <section class="card stack" role="alert">
            <h1 class="card__title"><app-icon name="alert" /> Link non valido o revocato</h1>
            <p>Questo link non apre nessun gruppo. Forse è stato rigenerato: chiedi il link nuovo a chi gestisce il gruppo.</p>
            <a class="btn btn--primary" routerLink="/">Torna all'inizio</a>
          </section>
        }
        @case ('error') {
          <section class="card stack" role="alert">
            <h1 class="card__title"><app-icon name="alert" /> Non riesco ad aprire il gruppo</h1>
            <p>{{ message() }}</p>
            <button type="button" class="btn btn--primary" (click)="open()">Riprova</button>
          </section>
        }
      }
    </main>
  `,
})
export class LinkEntryPage {
  private readonly pending = inject(PENDING_LINK);
  private readonly api = inject(GroupApi);
  private readonly devices = inject(DeviceGroups);
  private readonly session = inject(GroupSession);
  private readonly router = inject(Router);
  private readonly token = this.pending.token;

  protected readonly state = signal<'loading' | 'invalid' | 'error'>('loading');
  protected readonly message = signal('');

  constructor() {
    // Il token non resta nemmeno nella memoria condivisa: lo tiene solo questa pagina.
    this.pending.token = null;
    if (!this.token) {
      if (this.devices.groups().length) void this.router.navigateByUrl('/', { replaceUrl: true });
      else this.state.set('invalid');
      return;
    }
    void this.open();
  }

  protected async open(): Promise<void> {
    const token = this.token;
    if (!token) return;
    this.state.set('loading');
    try {
      const me = await unwrap(this.api.client.GET('/api/me', { headers: { Authorization: `Bearer ${token}` } }));
      const saved = this.devices.save({ groupId: me.group.id, token, name: me.group.name, isArchived: me.group.isArchived });
      this.session.switchTo(saved.groupId);
      await this.router.navigateByUrl(saved.whoChosen ? '/movimenti' : '/chi-sei', { replaceUrl: true });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) this.state.set('invalid');
      else {
        this.message.set(e instanceof Error ? e.message : 'Errore sconosciuto.');
        this.state.set('error');
      }
    }
  }
}
