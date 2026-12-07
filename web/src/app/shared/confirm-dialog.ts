import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { Confirm, inputValue } from '../core/ui/ui';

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
              <span class="field__label" i18n="@@shared.confirm.typeToConfirm">Per confermare scrivi <strong>{{ p.requireText }}</strong></span>
              <input class="input" autocomplete="off" [value]="typed()" (input)="typed.set(value($event))" />
            </label>
          }
          <div class="dialog__actions">
            <button #cancel type="button" class="btn btn--ghost" (click)="confirm.close(false)" i18n="@@common.cancel">Annulla</button>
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
  private readonly cancel = viewChild<ElementRef<HTMLButtonElement>>('cancel');
  private readonly injector = inject(Injector);

  constructor() {
    effect(() => {
      const el = this.dialog().nativeElement;
      const pending = this.confirm.pending();
      if (pending) {
        untracked(() => this.typed.set(''));
        // Si apre dopo il render del contenuto, così il focus va su "Annulla" (scelta sicura) e non sul
        // <dialog> vuoto.
        afterNextRender(
          () => {
            if (this.confirm.pending() !== pending) return;
            if (!el.open) el.showModal();
            this.cancel()?.nativeElement.focus();
          },
          { injector: this.injector },
        );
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
