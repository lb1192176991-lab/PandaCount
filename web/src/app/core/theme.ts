import { Injectable, signal } from '@angular/core';

export type ThemeChoice = 'system' | 'light' | 'dark';
export const THEME_KEY = 'pandacount.theme';

/**
 * Tema chiaro/scuro: di default segue il sistema; la scelta forzata è un attributo data-theme su
 * <html> (le variabili sono in styles/theme.css) ed è ricordata in localStorage.
 */
export function applyTheme(choice: ThemeChoice, doc: Document = document): void {
  const root = doc.documentElement;
  if (choice === 'system') delete root.dataset['theme'];
  else root.dataset['theme'] = choice;
}

export function readTheme(storage: Storage = localStorage): ThemeChoice {
  const v = storage.getItem(THEME_KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly choice = signal<ThemeChoice>(readTheme());

  set(choice: ThemeChoice): void {
    this.choice.set(choice);
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
    applyTheme(choice);
  }
}
