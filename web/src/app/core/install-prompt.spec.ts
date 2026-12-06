import { TestBed } from '@angular/core/testing';
import { INSTALL_DISMISSED_KEY, InstallPrompt, installMode, isIos, isStandalone } from './install-prompt';

describe('invito all\'installazione', () => {
  const base = { standalone: false, dismissed: false, promptAvailable: false, ios: false };

  it('installMode: pulsante dove il browser lo offre, istruzioni su iOS, niente se installata o già chiuso', () => {
    expect(installMode(base)).toBeNull();
    expect(installMode({ ...base, promptAvailable: true })).toBe('prompt');
    expect(installMode({ ...base, ios: true })).toBe('ios');
    expect(installMode({ ...base, promptAvailable: true, standalone: true })).toBeNull();
    expect(installMode({ ...base, ios: true, standalone: true })).toBeNull();
    expect(installMode({ ...base, promptAvailable: true, dismissed: true })).toBeNull();
    expect(installMode({ ...base, ios: true, dismissed: true })).toBeNull();
  });

  it('isIos riconosce iPhone e iPad (anche quando si presenta come Mac), non Android né desktop', () => {
    expect(isIos({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false);
    expect(isIos({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile', platform: 'Linux armv81', maxTouchPoints: 5 })).toBe(false);
  });

  it('isStandalone: display-mode standalone oppure navigator.standalone di iOS', () => {
    const media = (matches: boolean) => ({ matchMedia: () => ({ matches }) }) as unknown as Pick<Window, 'matchMedia'>;
    expect(isStandalone(media(false), {} as Navigator)).toBe(false);
    expect(isStandalone(media(true), {} as Navigator)).toBe(true);
    expect(isStandalone(media(false), { standalone: true } as unknown as Navigator)).toBe(true);
  });
});

describe('InstallPrompt', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  function promptEvent(outcome: 'accepted' | 'dismissed') {
    const event = new Event('beforeinstallprompt', { cancelable: true }) as Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
    event.prompt = vi.fn(() => Promise.resolve());
    event.userChoice = Promise.resolve({ outcome });
    return event;
  }

  it('beforeinstallprompt: niente barra del browser, compare l\'invito e il tocco apre la richiesta', async () => {
    const install = TestBed.inject(InstallPrompt);
    expect(install.mode()).toBeNull();
    const event = promptEvent('accepted');
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(install.mode()).toBe('prompt');

    await install.install();
    expect(event.prompt).toHaveBeenCalledTimes(1);
    // L'evento vale una volta sola: l'invito sparisce, ma non è stato rifiutato.
    expect(install.mode()).toBeNull();
    expect(localStorage.getItem(INSTALL_DISMISSED_KEY)).toBeNull();
  });

  it('chiuso una volta non viene riproposto, nemmeno al prossimo avvio', () => {
    const install = TestBed.inject(InstallPrompt);
    window.dispatchEvent(promptEvent('accepted'));
    install.dismiss();
    expect(install.mode()).toBeNull();
    expect(localStorage.getItem(INSTALL_DISMISSED_KEY)).not.toBeNull();

    TestBed.resetTestingModule();
    const next = TestBed.inject(InstallPrompt);
    window.dispatchEvent(promptEvent('accepted'));
    expect(next.mode()).toBeNull();
  });

  it('richiesta del browser rifiutata: vale come chiusura', async () => {
    const install = TestBed.inject(InstallPrompt);
    window.dispatchEvent(promptEvent('dismissed'));
    await install.install();
    expect(localStorage.getItem(INSTALL_DISMISSED_KEY)).not.toBeNull();
  });

  it('dopo appinstalled l\'invito sparisce', () => {
    const install = TestBed.inject(InstallPrompt);
    window.dispatchEvent(promptEvent('accepted'));
    window.dispatchEvent(new Event('appinstalled'));
    expect(install.mode()).toBeNull();
  });
});
