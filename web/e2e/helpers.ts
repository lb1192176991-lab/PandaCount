import { type Page, expect, test as base } from '@playwright/test';

// Dati sintetici: nomi inventati, nessun dato reale.
export const ADMIN_TOKEN =
  process.env['E2E_ADMIN_TOKEN'] ?? 'e2e-admin-token-0123456789-abcdefghijklmnop';
export const BASE_URL = process.env['E2E_BASE_URL'] ?? 'http://127.0.0.1:8080';

export interface Guard {
  /** Messaggi di console attesi in questo test (es. la risorsa 401 di un link rifiutato). */
  allow(pattern: RegExp): void;
}

/**
 * Ogni pagina aperta nel test è sorvegliata: errori di console, eccezioni non gestite e violazioni della
 * CSP fanno fallire il test (salvo i messaggi dichiarati con guard.allow).
 */
export const test = base.extend<{ guard: Guard }>({
  guard: [
    async ({ context }, use) => {
      const problems: string[] = [];
      const allowed: RegExp[] = [];
      await context.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (e) => {
          // Nel browser: l'errore in console è raccolto dal controllo qui sotto e fa fallire il test.
          // eslint-disable-next-line no-console
          console.error(`CSP: ${e.violatedDirective} ${e.blockedURI}`);
        });
      });
      const watch = (page: Page) => {
        page.on('console', (m) => {
          if (m.type() === 'error' || m.type() === 'warning')
            problems.push(`${m.type()}: ${m.text()}`);
        });
        page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      };
      context.pages().forEach(watch);
      context.on('page', watch);
      await use({ allow: (p) => allowed.push(p) });
      expect(problems.filter((p) => !allowed.some((a) => a.test(p)) || p.includes('CSP:'))).toEqual(
        [],
      );
    },
    { auto: true },
  ],
});
export { expect };

async function api<T>(
  path: string,
  init: { token?: string; method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.token) headers['Authorization'] = `Bearer ${init.token}`;
  const res = await fetch(BASE_URL + path, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Gruppo nuovo creato dall'API di amministrazione (per i test che non riguardano /admin). */
export async function newGroup(
  name: string,
  members: string[] = [],
): Promise<{ token: string; linkPath: string }> {
  const r = await api<{ link: { linkPath: string } }>('/api/admin/groups', {
    token: ADMIN_TOKEN,
    method: 'POST',
    body: { name, currency: 'EUR' },
  });
  const token = r.link.linkPath.split('#')[1];
  for (const m of members) await api('/api/members', { token, method: 'POST', body: { name: m } });
  return { token, linkPath: r.link.linkPath };
}

export async function listEntries(
  token: string,
): Promise<{ totalCount: number; items: { description: string }[] }> {
  return api('/api/entries?pageSize=500', { token });
}

/** Entra nel gruppo dal link e risponde a "Chi sei?". */
export async function enter(page: Page, linkPath: string, who: string | null): Promise<void> {
  await page.goto(linkPath);
  await page.waitForURL('**/chi-sei');
  await expect(page).not.toHaveURL(/#/);
  if (who) await page.getByRole('button', { name: who }).click();
  else await page.getByRole('button', { name: 'Sto solo guardando' }).click();
  await page.waitForURL('**/movimenti');
}
