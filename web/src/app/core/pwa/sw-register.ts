import { ApplicationRef, inject } from '@angular/core';

export const SW_SCRIPT = '/ngsw-worker.js';
/** Nome della policy Trusted Types: deve comparire in `trusted-types` nella CSP del server (SecurityHeadersMiddleware.cs). */
export const SW_POLICY = 'pandacount#sw';
/** Attesa massima prima di registrare, se l'app non diventa stabile. */
const MAX_WAIT_MS = 10_000;

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL: (input: string) => string }): { createScriptURL(input: string): unknown };
}

/**
 * URL del service worker per `navigator.serviceWorker.register`. La CSP ha `require-trusted-types-for
 * 'script'`: nei browser con Trusted Types `register` accetta solo un TrustedScriptURL, non una stringa.
 * La policy ignora l'argomento e restituisce sempre lo stesso URL costante: non può servire a caricare
 * altro. Nei browser senza Trusted Types si usa la stringa.
 */
export function swScriptUrl(trustedTypes: TrustedTypesLike | undefined): unknown {
  if (!trustedTypes) return SW_SCRIPT;
  return trustedTypes.createPolicy(SW_POLICY, { createScriptURL: () => SW_SCRIPT }).createScriptURL(SW_SCRIPT);
}

/**
 * Registra il service worker di Angular quando l'app è stabile, per non rallentare il primo caricamento.
 * Se la registrazione fallisce l'app funziona lo stesso, solo senza uso offline.
 */
export function registerServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const appRef = inject(ApplicationRef);
  const wait = new Promise<void>((resolve) => setTimeout(resolve, MAX_WAIT_MS));
  void Promise.race([appRef.whenStable(), wait]).then(async () => {
    if (appRef.destroyed) return;
    try {
      const url = swScriptUrl((globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes);
      await navigator.serviceWorker.register(url as string, { scope: '/' });
    } catch {
      // Navigazione privata, browser senza service worker, CSP di un proxy: si resta senza uso offline.
    }
  });
}
