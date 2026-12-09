import type { Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, enter, expect, test } from './helpers';

// Dati di pagamento dei membri: inseriti in «Membri», mostrati sotto i rimborsi suggeriti (Copia IBAN, Paga con
// PayPal, nota), anche senza rete dai dati salvati sul dispositivo. Dati sintetici: Anna, Bruno; IBAN di esempio.

const IBAN = 'IT60X0542811101000000123456';

async function call<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Dati di pagamento dei membri salvati in IndexedDB per l'uso offline: nome → IBAN. */
function savedIbans(page: Page, groupId: string): Promise<Record<string, string | null>> {
  return page.evaluate(async (id) => {
    const name = 'pandacount-offline';
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return {};
    return new Promise<Record<string, string | null>>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const get = db.transaction('groups').objectStore('groups').get(id);
        get.onerror = () => reject(get.error);
        get.onsuccess = () => {
          db.close();
          const members = (get.result?.members ?? []) as {
            name: string;
            payment?: { iban?: string | null } | null;
          }[];
          resolve(Object.fromEntries(members.map((m) => [m.name, m.payment?.iban ?? null])));
        };
      };
    });
  }, groupId);
}

/** Aspetta che il service worker controlli la pagina e abbia in cache tutti i file dell'app. */
async function appCached(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          if (!navigator.serviceWorker.controller) return 'service worker non attivo';
          const manifest = (await (await fetch('/ngsw.json?ngsw-bypass=true')).json()) as {
            assetGroups: { urls: string[] }[];
          };
          const wanted = manifest.assetGroups.flatMap((g) => g.urls);
          const cached = new Set<string>();
          for (const name of await caches.keys()) {
            for (const req of await (await caches.open(name)).keys())
              cached.add(new URL(req.url).pathname);
          }
          return wanted.every((u) => cached.has(u)) ? 'ok' : 'file mancanti';
        }),
      { timeout: 30_000 },
    )
    .toBe('ok');
}

test('dati di pagamento: si inseriscono in «Membri» e compaiono nei rimborsi suggeriti, anche offline', async ({
  context,
  page,
  guard,
}) => {
  const created = await call<{ group: { id: string }; link: { linkPath: string } }>(
    '/api/admin/groups',
    ADMIN_TOKEN,
    'POST',
    { name: `Pagamenti e2e ${Date.now()}`, currency: 'EUR' },
  );
  const token = created.link.linkPath.split('#')[1];
  const anna = await call<{ id: string }>('/api/members', token, 'POST', { name: 'Anna' });
  const bruno = await call<{ id: string }>('/api/members', token, 'POST', { name: 'Bruno' });
  // Bruno paga 24,60 € per tutti e due: Anna gli deve 12,30 €.
  await call('/api/entries', token, 'POST', {
    date: '2026-12-01',
    type: 'expense',
    description: 'Pizza',
    paidById: bruno.id,
    totalCents: 2460,
    splitMode: 'equal',
    shares: [{ memberId: anna.id }, { memberId: bruno.id }],
  });

  await enter(page, created.link.linkPath, 'Bruno');
  await page.goto('/membri');
  await page.getByRole('button', { name: 'Dati di pagamento di Bruno' }).click();
  const form = page.getByRole('form', { name: 'Dati di pagamento di Bruno' });
  await expect(form).toContainText('Li vede chiunque abbia il link del gruppo');

  // IBAN sbagliato: errore accanto al campo, niente salvato.
  await form.getByLabel('IBAN').fill('IT60 X054 2811 1010 0000 0123 457');
  await form.getByRole('button', { name: 'Salva' }).click();
  await expect(form.getByLabel('IBAN')).toHaveAttribute('aria-invalid', 'true');
  await expect(form.locator('#payment-iban-help')).toContainText("L'IBAN non è valido");

  await form.getByLabel('IBAN').fill(' it60 x054 2811 1010 0000 0123 456 ');
  await form.getByLabel('PayPal.me').fill('https://paypal.me/bruno82');
  await form.getByLabel('Nota').fill('Satispay: 333 1234567');
  await form.getByRole('button', { name: 'Salva' }).click();
  await expect(page.getByText('Dati di pagamento aggiornati.')).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId('member-payment')).toHaveText(
    'IBAN IT60 X054 2811 1010 0000 0123 456 · paypal.me/bruno82 · Satispay: 333 1234567',
  );
  const saved = await call<{ payment: unknown }>(`/api/members/${bruno.id}`, token);
  expect(saved.payment).toEqual({ iban: IBAN, paypalMe: 'bruno82', note: 'Satispay: 333 1234567' });

  // Rimborsi suggeriti: sotto «Anna deve 12,30 € a Bruno» le opzioni per pagarlo.
  await page.getByRole('link', { name: 'Saldi' }).first().click();
  const options = page.getByRole('group', { name: 'Come pagare Bruno' });
  await expect(options.getByTestId('payment-iban')).toHaveText('IT60 X054 2811 1010 0000 0123 456');
  await expect(options.getByTestId('payment-paypal')).toHaveAttribute(
    'href',
    'https://paypal.me/bruno82/12.30EUR',
  );
  await expect(options.getByTestId('payment-paypal')).toHaveAttribute('target', '_blank');
  await expect(options.getByTestId('payment-note')).toHaveText('Satispay: 333 1234567');
  // I pulsanti restano grandi abbastanza da toccare (44 px).
  const copy = options.getByRole('button', { name: 'Copia IBAN di Bruno' });
  expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await copy.click();
  await expect(
    page.getByRole('status').filter({ hasText: 'IBAN di Bruno copiato.' }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(IBAN);

  // Senza rete: le stesse opzioni dai dati salvati sul dispositivo; «Segna come pagato» disattivato.
  await expect.poll(async () => (await savedIbans(page, created.group.id))['Bruno']).toBe(IBAN);
  guard.allow(/net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to load resource/);
  await appCached(page);
  await context.setOffline(true);
  // L'app si riapre dal service worker: membri e rimborsi arrivano da IndexedDB.
  await page.reload();
  await expect(page.locator('#offline-banner')).toContainText('Sei offline');
  await expect(options.getByTestId('payment-iban')).toHaveText('IT60 X054 2811 1010 0000 0123 456');
  await expect(options.getByTestId('payment-paypal')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Segna come pagato' })).toBeDisabled();
  // In «Membri» il form non si apre senza rete.
  await page.getByRole('link', { name: 'Membri' }).click();
  await expect(page.getByRole('button', { name: 'Dati di pagamento di Bruno' })).toBeDisabled();
  await context.setOffline(false);
});
