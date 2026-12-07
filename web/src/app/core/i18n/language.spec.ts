import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { clearTranslations, loadTranslations } from '@angular/localize';
import { entryTypeLabel } from '../domain/format';
import { SOURCE_LANGUAGE, type TranslationFile, loadLanguage, pickLanguage } from './language';

@Component({
  selector: 'app-i18n-probe',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<p i18n="@@test.probe.title">Saldi</p>
    <p i18n="@@test.probe.count">{n(), plural, =1 {1 movimento} other {{{ n() }} movimenti}}</p>
    <input aria-label="Cerca" i18n-aria-label="@@test.probe.search" />`,
})
class Probe {
  readonly n = signal(3);
}

describe('lingua dell\'interfaccia', () => {
  afterEach(() => {
    clearTranslations();
    document.documentElement.lang = 'it';
  });

  it('pickLanguage: italiano se nessuna lingua preferita è tradotta', () => {
    expect(pickLanguage(['en-US', 'de'])).toBe(SOURCE_LANGUAGE);
    expect(pickLanguage([])).toBe(SOURCE_LANGUAGE);
    expect(pickLanguage(['en-GB', 'it-IT'], ['en'])).toBe('en');
    expect(pickLanguage(['it-IT', 'en'], ['en'])).toBe(SOURCE_LANGUAGE);
    expect(pickLanguage(['fr', 'de-CH'], ['de'])).toBe('de');
  });

  it('loadLanguage: per l\'italiano nessuna richiesta', async () => {
    const fetchFn = vi.fn();
    await loadLanguage('it', document, fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(entryTypeLabel('expense')).toBe('Spesa');
  });

  it('loadLanguage: scarica /i18n/<lingua>.json e traduce i testi $localize (ID del catalogo)', async () => {
    const file: TranslationFile = { locale: 'en', translations: { 'domain.entryType.expense': 'Expense', 'domain.entryType.income': 'Income' } };
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(file), { status: 200 }));
    await loadLanguage('en', document, fetchFn);
    expect(fetchFn).toHaveBeenCalledWith('/i18n/en.json');
    expect(entryTypeLabel('expense')).toBe('Expense');
    expect(entryTypeLabel('income')).toBe('Income');
    // ID senza traduzione: resta il testo italiano.
    expect(entryTypeLabel('transfer')).toBe('Rimborso');
    expect(document.documentElement.lang).toBe('en');
  });

  it('loadLanguage: traduzione assente → errore (main.ts parte comunque in italiano)', async () => {
    const fetchFn = vi.fn(async () => new Response('', { status: 404 }));
    await expect(loadLanguage('en', document, fetchFn)).rejects.toThrow();
    expect(entryTypeLabel('expense')).toBe('Spesa');
  });

  it('template: con le traduzioni caricate prima del primo render cambiano testi, plurali e attributi', () => {
    loadTranslations({
      'test.probe.title': 'Balances',
      'test.probe.count': '{VAR_PLURAL, plural, =1 {1 entry} other {{INTERPOLATION} entries}}',
      'test.probe.search': 'Search',
    });
    const fixture = TestBed.createComponent(Probe);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const [title, count] = Array.from(el.querySelectorAll('p')).map((p) => p.textContent?.trim());
    expect(title).toBe('Balances');
    expect(count).toBe('3 entries');
    expect(el.querySelector('input')?.getAttribute('aria-label')).toBe('Search');
  });
});
