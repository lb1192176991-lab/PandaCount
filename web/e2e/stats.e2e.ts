import type { Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, enter, expect, test } from './helpers';

// Pagina «Statistiche»: numeri, barre e periodo; poi lo stesso calcolo senza rete.
// La sorveglianza di helpers.ts fa fallire il test a ogni violazione della CSP: le barre prendono le misure
// via CSSOM e devono disegnarsi senza violazioni. Dati sintetici: Anna, Bruno, Carla.

async function call<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Testo senza gli spazi non separabili degli importi. */
const plain = (s: string) =>
  s
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

async function textOf(page: Page, testId: string): Promise<string> {
  return plain(await page.getByTestId(testId).innerText());
}

/** Numero di movimenti del gruppo salvati in IndexedDB (sincronizzazione per l'uso offline). */
function savedEntries(page: Page, groupId: string): Promise<number> {
  return page.evaluate(async (id) => {
    const name = 'pandacount-offline';
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return 0;
    return new Promise<number>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction('entries').objectStore('entries').getAll();
        all.onerror = () => reject(all.error);
        all.onsuccess = () => {
          db.close();
          resolve((all.result as { groupId: string }[]).filter((r) => r.groupId === id).length);
        };
      };
    });
  }, groupId);
}

test('statistiche: totali, categorie, membri, mesi e periodo; poi senza rete dai movimenti salvati', async ({
  context,
  page,
  guard,
}) => {
  const created = await call<{ group: { id: string }; link: { linkPath: string } }>(
    '/api/admin/groups',
    ADMIN_TOKEN,
    'POST',
    {
      name: `Statistiche e2e ${Date.now()}`,
      currency: 'EUR',
    },
  );
  const token = created.link.linkPath.split('#')[1];
  const id: Record<string, string> = {};
  for (const m of ['Anna', 'Bruno', 'Carla'])
    id[m] = (await call<{ id: string }>('/api/members', token, 'POST', { name: m })).id;

  // Questo mese: 30,00 Cibo e 50,00 USD (46,13 €) Viaggi, più un'entrata, un rimborso e una spesa eliminata.
  // L'anno scorso: 10,01 Cibo.
  const now = new Date();
  const year = now.getFullYear();
  const thisMonth = `${year}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const lastYear = `${year - 1}-06-15`;
  const entry = (
    date: string,
    type: string,
    description: string,
    paidBy: string,
    totalCents: number,
    among: string[],
    extra: Record<string, unknown> = {},
  ) =>
    call<{ id: string }>('/api/entries', token, 'POST', {
      date,
      type,
      description,
      paidById: id[paidBy],
      totalCents,
      splitMode: 'equal',
      shares: among.map((m) => ({ memberId: id[m] })),
      ...extra,
    });
  await entry(thisMonth, 'expense', 'Cena al rifugio', 'Anna', 3000, ['Anna', 'Bruno', 'Carla'], {
    category: 'Cibo',
  });
  await entry(thisMonth, 'expense', 'Taxi a New York', 'Bruno', 5000, ['Anna', 'Bruno'], {
    category: 'Viaggi',
    originalCurrency: 'USD',
    exchangeRate: 0.9225,
  });
  await entry(lastYear, 'expense', 'Pizza', 'Bruno', 1001, ['Anna', 'Bruno'], { category: 'Cibo' });
  await entry(thisMonth, 'income', 'Caparra restituita', 'Carla', 2000, ['Anna']);
  await entry(thisMonth, 'transfer', 'Rimborso', 'Bruno', 700, ['Anna']);
  const deleted = await entry(thisMonth, 'expense', 'Spesa sbagliata', 'Carla', 999, ['Carla'], {
    category: 'Svago',
  });
  await call(`/api/entries/${deleted.id}`, token, 'DELETE');

  await enter(page, created.link.linkPath, 'Anna');
  await page.getByRole('link', { name: 'Saldi' }).first().click();
  await page.getByRole('link', { name: 'Statistiche' }).click();
  await expect(page).toHaveURL(/\/statistiche$/);
  await expect(page).toHaveTitle('Statistiche · PandaCount');
  await expect(page.getByRole('heading', { name: 'Statistiche', level: 1 })).toBeVisible();

  // Tutto: 30,00 + 46,13 + 10,01; l'entrata è a parte, rimborso e spesa eliminata non contano.
  await expect(page.getByRole('radio', { name: 'Tutto' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('stats-total')).toHaveText(/86,14/);
  await expect(page.getByTestId('stats-count')).toHaveText('3');
  await expect(page.getByTestId('stats-average')).toHaveText(/28,71/);
  await expect(page.getByTestId('stats-income')).toHaveText(/20,00/);
  expect(await textOf(page, 'stats-largest')).toContain('Taxi a New York');
  expect(await textOf(page, 'stats-largest')).toContain('pagata da Bruno');
  expect(await textOf(page, 'stats-currencies')).toMatch(/50,00 USD · 1 spesa\s*46,13 €/);

  // Per categoria: ordinate per importo, con numeri leggibili e barre proporzionali.
  const categories = page.getByTestId('stats-categories').locator('.statistics__row');
  await expect(categories).toHaveCount(2);
  expect(plain(await categories.nth(0).innerText())).toMatch(/^Viaggi 46,13 € 54% · 1 spesa$/);
  expect(plain(await categories.nth(1).innerText())).toMatch(/^Cibo 40,01 € 46% · 2 spese$/);
  await expect(page.getByText('Svago')).toHaveCount(0);
  const track = (await categories.nth(0).locator('.statistics__track').boundingBox())!;
  const first = (await categories.nth(0).locator('.statistics__bar').boundingBox())!;
  const second = (await categories.nth(1).locator('.statistics__bar').boundingBox())!;
  expect(track.width).toBeGreaterThan(100);
  // La più grande riempie la traccia, l'altra è l'87% (40,01 / 46,13).
  expect(Math.abs(first.width - track.width)).toBeLessThan(1.5);
  expect(second.width / first.width).toBeGreaterThan(0.85);
  expect(second.width / first.width).toBeLessThan(0.89);
  expect(first.height).toBeGreaterThan(4);

  // Per membro: quanto ha pagato e quanto è la sua parte.
  const members = page.getByTestId('stats-members').locator('.statistics__member');
  await expect(members).toHaveCount(3);
  await expect(members.nth(0)).toContainText('Anna');
  await expect(members.nth(0)).toContainText('tu');
  await expect(members.nth(0).getByTestId('stats-paid')).toHaveText(/^30,00/);
  await expect(members.nth(1).getByTestId('stats-paid')).toHaveText(/^56,14/);
  await expect(members.nth(2).getByTestId('stats-paid')).toHaveText(/^0,00/);
  await expect(members.nth(2).getByTestId('stats-share')).toHaveText(/^10,00/);
  expect(
    (await members.nth(1).locator('.statistics__bar--paid').boundingBox())!.width,
  ).toBeGreaterThan(100);

  // Andamento per mese: una colonna per ogni mese dall'anno scorso a oggi, e la tabella con i numeri.
  const columns = page.getByTestId('stats-month-chart').locator('.statistics__column');
  expect(await columns.count()).toBeGreaterThanOrEqual(7);
  expect(
    (await columns.last().locator('.statistics__column-bar').boundingBox())!.height,
  ).toBeGreaterThan(80);
  const rows = page.getByTestId('stats-months').locator('tbody tr');
  await expect(rows).toHaveCount(2);
  expect(plain(await rows.nth(0).innerText())).toMatch(/76,13 € 20,00 €$/);
  expect(plain(await rows.nth(1).innerText())).toMatch(/^Giugno \d{4} 10,01 € 0,00 €$/);

  // Quest'anno e questo mese: la pizza dell'anno scorso esce.
  await page.getByRole('radio', { name: "Quest'anno" }).click();
  await expect(page.getByTestId('stats-total')).toHaveText(/76,13/);
  await expect(page.getByTestId('stats-count')).toHaveText('2');
  await expect(page.getByTestId('stats-months').locator('tbody tr')).toHaveCount(1);
  await expect(page.getByTestId('stats-month-chart')).toHaveCount(0);
  await page.getByRole('radio', { name: 'Questo mese' }).click();
  await expect(page.getByRole('radio', { name: 'Questo mese' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(page.getByTestId('stats-total')).toHaveText(/76,13/);

  // Intervallo: solo giugno dell'anno scorso.
  await page.getByRole('radio', { name: 'Intervallo' }).click();
  await page.getByLabel('Dal', { exact: true }).fill(`${year - 1}-06-01`);
  await page.getByLabel('Al', { exact: true }).fill(`${year - 1}-06-30`);
  await expect(page.getByTestId('stats-total')).toHaveText(/10,01/);
  await expect(page.getByTestId('stats-period')).toHaveText(
    `Dal 1 giu ${year - 1} al 30 giu ${year - 1}.`,
  );
  await expect(page.getByTestId('stats-income')).toHaveCount(0);
  // Un intervallo senza movimenti.
  await page.getByLabel('Al', { exact: true }).fill(`${year - 1}-06-10`);
  await expect(page.getByTestId('stats-empty')).toHaveText('Nessun movimento in questo periodo.');
  await expect(page.getByTestId('stats-total')).toHaveText(/0,00/);

  // Tema scuro: stessi numeri, barre ancora disegnate.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('radio', { name: 'Tutto' }).click();
  await expect(page.getByTestId('stats-total')).toHaveText(/86,14/);
  await expect(
    page.getByTestId('stats-categories').locator('.statistics__bar').first(),
  ).toBeVisible();

  // La spesa più grande porta al movimento.
  await page.getByTestId('stats-largest').click();
  await expect(page.getByRole('heading', { name: 'Taxi a New York' })).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('stats-total')).toHaveText(/86,14/);

  // Senza rete: le stesse statistiche, calcolate dai movimenti salvati sul dispositivo (anche quello eliminato è salvato).
  await expect.poll(() => savedEntries(page, created.group.id), { timeout: 15_000 }).toBe(6);
  guard.allow(/net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to load resource/);
  await context.setOffline(true);
  await page.getByRole('radio', { name: "Quest'anno" }).click();
  await expect(page.getByTestId('stats-offline')).toContainText('salvati su questo dispositivo');
  await expect(page.getByTestId('stats-total')).toHaveText(/76,13/);
  await expect(page.getByTestId('stats-count')).toHaveText('2');
  await page.getByRole('radio', { name: 'Tutto' }).click();
  await expect(page.getByTestId('stats-total')).toHaveText(/86,14/);
  await expect(page.getByTestId('stats-average')).toHaveText(/28,71/);
  await expect(page.getByTestId('stats-income')).toHaveText(/20,00/);
  expect(await textOf(page, 'stats-currencies')).toMatch(/50,00 USD · 1 spesa\s*46,13 €/);
  await expect(
    page
      .getByTestId('stats-members')
      .locator('.statistics__member')
      .nth(1)
      .getByTestId('stats-paid'),
  ).toHaveText(/^56,14/);

  // Torna la rete: di nuovo i numeri del server, senza la nota.
  await context.setOffline(false);
  await page.getByRole('radio', { name: 'Questo mese' }).click();
  await expect(page.getByTestId('stats-total')).toHaveText(/76,13/);
  await expect(page.getByTestId('stats-offline')).toHaveCount(0);
});

test('statistiche: gruppo senza movimenti', async ({ page }) => {
  const created = await call<{ link: { linkPath: string } }>(
    '/api/admin/groups',
    ADMIN_TOKEN,
    'POST',
    {
      name: `Statistiche vuote e2e ${Date.now()}`,
      currency: 'EUR',
    },
  );
  await enter(page, created.link.linkPath, null);
  await page.goto('/statistiche');
  await expect(page.getByTestId('stats-total')).toHaveText(/0,00/);
  await expect(page.getByTestId('stats-empty')).toHaveText('Nessun movimento in questo periodo.');
  await expect(page.getByRole('link', { name: 'Saldi' }).first()).toBeVisible();
});
