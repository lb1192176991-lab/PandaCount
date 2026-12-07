import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ApiStatus } from './core/http/api';
import { AppUpdate } from './core/pwa/app-update';
import { Toasts } from './core/ui/ui';
import { ConfirmDialog } from './shared/confirm-dialog';
import { Icon } from './shared/icon';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, ConfirmDialog, Icon],
  template: `
    <router-outlet />
    @if (waitSeconds() > 0) {
      <div class="rate-limit" role="status">
        <app-icon name="clock" />
        <span i18n="@@app.rateLimited">Troppe richieste. Riprova tra {waitSeconds(), plural, =1 {1 secondo} other {{{ waitSeconds() }} secondi}}.</span>
      </div>
    }
    @if (update.available()) {
      <div class="update" role="status">
        <span i18n="@@app.update.available">È disponibile una versione nuova.</span>
        <button type="button" class="btn btn--small btn--primary" (click)="update.reload()" i18n="@@app.update.reload">Ricarica</button>
      </div>
    }
    <div class="toasts" aria-live="polite" aria-atomic="false">
      @for (t of toasts.items(); track t.id) {
        <div class="toast" [class.toast--error]="t.kind === 'error'" [class.toast--success]="t.kind === 'success'" role="status">
          <span class="toast__text">{{ t.text }}</span>
          @if (t.action; as a) {
            <button type="button" class="toast__action" (click)="a.run(); toasts.dismiss(t.id)">{{ a.label }}</button>
          }
          <button type="button" class="toast__close" aria-label="Chiudi" i18n-aria-label="@@common.close" (click)="toasts.dismiss(t.id)">
            <app-icon name="x" />
          </button>
        </div>
      }
    </div>
    <app-confirm-dialog />
  `,
})
export class App {
  protected readonly toasts = inject(Toasts);
  protected readonly update = inject(AppUpdate);
  private readonly status = inject(ApiStatus);
  private readonly now = signal(Date.now());
  protected readonly waitSeconds = computed(() => {
    const until = this.status.rateLimitedUntil();
    return until ? Math.max(0, Math.ceil((until - this.now()) / 1000)) : 0;
  });

  constructor() {
    const timer = setInterval(() => {
      if (this.status.rateLimitedUntil()) this.now.set(Date.now());
    }, 1000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}
