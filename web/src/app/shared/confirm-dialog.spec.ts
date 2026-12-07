import { TestBed } from '@angular/core/testing';
import { Confirm } from '../core/ui/ui';
import { ConfirmDialog } from './confirm-dialog';

describe('ConfirmDialog', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    // jsdom non implementa showModal/close.
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
  });

  it('si apre dopo il render con il focus su "Annulla"', async () => {
    const fixture = TestBed.createComponent(ConfirmDialog);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    const confirm = TestBed.inject(Confirm);
    const answer = confirm.ask({ title: 'Eliminare?', confirmLabel: 'Elimina', danger: true });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('dialog')?.hasAttribute('open')).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Annulla');
    (document.activeElement as HTMLButtonElement).click();
    expect(await answer).toBe(false);
    fixture.nativeElement.remove();
  });
});
