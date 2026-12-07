import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Toasts } from '../core/ui/ui';
import { CopyLink } from './copy-link';

@Component({
  imports: [CopyLink],
  template: `
    <app-copy-link [url]="url()" testId="personal-link" copied="Link personale copiato negli appunti.">
      <span class="field__label">Link personale</span>
      <button type="button" class="btn btn--ghost">Nascondi</button>
    </app-copy-link>
  `,
})
class Host {
  readonly url = signal('https://example.test/g#abc');
}

describe('CopyLink', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, toasts: TestBed.inject(Toasts) };
  }

  it("etichetta nel campo, link in sola lettura e gli altri pulsanti dopo «Copia»", () => {
    const { el } = setup();
    const input = el.querySelector<HTMLInputElement>('label.field input[data-testid="personal-link"]')!;
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe('https://example.test/g#abc');
    expect(el.querySelector('label.field .field__label')?.textContent).toBe('Link personale');
    expect(Array.from(el.querySelectorAll('.row button')).map((b) => b.textContent?.trim())).toEqual(['Copia', 'Nascondi']);
  });

  it('«Copia» mette il link negli appunti e lo dice; se non riesce invita a copiarlo a mano', async () => {
    const { el, toasts } = setup();
    const show = vi.spyOn(toasts, 'show');
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    el.querySelector<HTMLButtonElement>('.row button')!.click();
    await new Promise((r) => setTimeout(r));
    expect(writeText).toHaveBeenCalledWith('https://example.test/g#abc');
    expect(show).toHaveBeenCalledWith('Link personale copiato negli appunti.', 'success');

    writeText.mockImplementation(() => Promise.reject(new Error('negato')));
    el.querySelector<HTMLButtonElement>('.row button')!.click();
    await new Promise((r) => setTimeout(r));
    expect(show).toHaveBeenLastCalledWith('Copia non riuscita: seleziona il link e copialo a mano.', 'error');
  });
});
