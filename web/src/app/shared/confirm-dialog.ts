import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, signal, viewChild } from '@angular/core';
import { Confirm, inputValue } from '../core/ui';

/** Finestra di conferma: <dialog> nativo (focus intrappolato, Esc per annullare). */
@Component({
  selector: 'app-confirm-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #dialog class="dialog" aria-labelledby="confirm-title" (close)="onClose()">
      @if (confirm.pending(); as p) {
        <form method="dialog" class="dialog__body" (submit)="submit($event)">
          <h2 id="confirm-title" class="dialog__title">{{ p.title }}</h2>
          @if (p.message) {
            <p class="dialog__text">{{ p.message }}</p>
          }
          @if (p.requireText) {
            <label class="field">
              <span class="field__label">Per confermare scrivi <strong>{{ p.requireText }}</strong></span>
              <input class="input" autocomplete="off" [value]="typed()" (input)="typed.set(value($event))" />
            </label>
          }
          <div class="dialog__actions">
            <button type="button" class="btn btn--ghost" (click)="confirm.close(false)">Annulla</button>
            <button
              type="submit"
              class="btn"
              [class.btn--danger]="p.danger"
              [class.btn--primary]="!p.danger"
              [disabled]="!!p.requireText && typed() !== p.requireText"
            >
              {{ p.confirmLabel }}
            </button>
          </div>
        </form>
      }
    </dialog>
  `,
})
export class ConfirmDialog {
  protected readonly confirm = inject(Confirm);
  protected readonly typed = signal('');
  protected readonly value = inputValue;
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  constructor() {
    effect(() => {
      const el = this.dialog().nativeElement;
      if (this.confirm.pending()) {
        this.typed.set('');
        if (!el.open) el.showModal();
      } else if (el.open) el.close();
    });
  }

  protected submit(e: Event): void {
    e.preventDefault();
    const p = this.confirm.pending();
    if (p?.requireText && this.typed() !== p.requireText) return;
    this.confirm.close(true);
  }

  protected onClose(): void {
    if (this.confirm.pending()) this.confirm.close(false);
  }
}
