import { SW_POLICY, SW_SCRIPT, swScriptUrl } from './sw-register';

describe('swScriptUrl (Trusted Types per la registrazione del service worker)', () => {
  it('senza Trusted Types usa la stringa', () => {
    expect(swScriptUrl(undefined)).toBe('/ngsw-worker.js');
  });

  it('crea la policy dichiarata nella CSP, che restituisce sempre e solo l\'URL del service worker', () => {
    const created: { name: string; rule: (input: string) => string }[] = [];
    const trustedTypes = {
      createPolicy(name: string, rules: { createScriptURL: (input: string) => string }) {
        created.push({ name, rule: rules.createScriptURL });
        return { createScriptURL: (input: string) => ({ trusted: rules.createScriptURL(input) }) };
      },
    };
    expect(swScriptUrl(trustedTypes)).toEqual({ trusted: SW_SCRIPT });
    expect(created.map((c) => c.name)).toEqual([SW_POLICY]);
    expect(SW_POLICY).toBe('pandacount#sw');
    // Qualunque argomento: l'URL non cambia.
    expect(created[0].rule('https://altrove.example/malevolo.js')).toBe('/ngsw-worker.js');
    expect(created[0].rule('data:text/javascript,alert(1)')).toBe('/ngsw-worker.js');
  });
});
