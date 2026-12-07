import { type Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, enter, expect, newGroup, test } from './helpers';

// Quote «Importi» precompilate, valuta estera, conflitto di modifica e valuta del gruppo dall'amministrazione.
// Dati sintetici: Anna, Bruno, Carla.

interface Share {
  memberId: string;
  memberName: string;
  amountCents: number;
  originalAmountCents: number | null;
}
interface Entry {
  id: string;
  description: string;
  totalCents: number;
  version: number;
  deletedAt: string | null;
  originalCurrency: string | null;
  originalTotalCents: number | null;
  exchangeRate: number | null;
  shares: Share[];
}

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function members(token: string): Promise<Record<string, string>> {
  const list = await call<{ id: string; name: string }[]>(token, 'GET', '/api/members');
  return Object.fromEntries(list.map((m) => [m.name, m.id]));
}

async function entries(token: string): Promise<Entry[]> {
  return (
    await call<{ items: Entry[] }>(token, 'GET', '/api/entries?pageSize=500&includeDeleted=true')
  ).items;
}

/** Spesa da 10,00 € pagata da Anna e divisa in parti uguali tra tutti, creata dall'API. */
async function newExpense(token: string, description: string): Promise<Entry> {
  const ids = await members(token);
  return call<Entry>(token, 'POST', '/api/entries', expenseBody(ids, description, 1000));
}

function expenseBody(ids: Record<string, string>, description: string, totalCents: number) {
  return {
    date: '2026-12-01',
    type: 'expense',
    description,
    paidById: ids['Anna'],
    totalCents,
    splitMode: 'equal',
    shares: Object.values(ids).map((memberId) => ({ memberId })),
  };
}

/** Quote per nome, come le restituisce l'API. */
const byName = (e: Entry, pick: (s: Share) => number | null) =>
  Object.fromEntries(e.shares.map((s) => [s.memberName, pick(s)]));

const quota = (page: Page, name: string) => page.getByLabel(`Quota di ${name}`);

test('«Importi»: le quote partono dalla divisione in parti uguali e seguono totale e membri finché non le tocchi', async ({
  page,
}) => {
  const g = await newGroup(`Quote ${Date.now()}`, ['Anna', 'Bruno', 'Carla']);
  await enter(page, g.linkPath, 'Anna');
  await page.getByRole('link', { name: 'Nuovo movimento' }).click();
  await page.getByLabel('Descrizione').fill('Pizza');
  await page.getByLabel(/Importo/).fill('10,00');

  // Passaggio a «Importi»: stessi centesimi di «In parti uguali» (il resto ad Anna, prima per nome).
  await page.getByRole('radio', { name: 'Importi' }).click();
  await expect(quota(page, 'Anna')).toHaveValue('3,34');
  await expect(quota(page, 'Bruno')).toHaveValue('3,33');
  await expect(quota(page, 'Carla')).toHaveValue('3,33');
  await expect(page.getByText('Tutto assegnato')).toBeVisible();

  // Cambia il totale: si ricalcolano.
  await page.getByLabel(/Importo/).fill('20');
  await expect(quota(page, 'Anna')).toHaveValue('6,67');
  await expect(quota(page, 'Bruno')).toHaveValue('6,67');
  await expect(quota(page, 'Carla')).toHaveValue('6,66');

  // Cambiano i membri: si ricalcolano tra quelli rimasti.
  await page.getByRole('checkbox', { name: 'Carla' }).uncheck();
  await expect(quota(page, 'Anna')).toHaveValue('10,00');
  await expect(quota(page, 'Bruno')).toHaveValue('10,00');
  await expect(quota(page, 'Carla')).toHaveCount(0);

  // Dalla prima quota scritta a mano le cifre non si toccano più.
  await quota(page, 'Anna').fill('12');
  await page.getByLabel(/Importo/).fill('22');
  await expect(quota(page, 'Anna')).toHaveValue('12');
  await expect(quota(page, 'Bruno')).toHaveValue('10,00');
  await expect(page.getByText('Tutto assegnato')).toBeVisible();
  await page.getByRole('radio', { name: 'In parti uguali' }).click();
  await page.getByRole('radio', { name: 'Importi' }).click();
  await expect(quota(page, 'Anna')).toHaveValue('12');
  await expect(quota(page, 'Bruno')).toHaveValue('10,00');

  await page.getByRole('button', { name: 'Aggiungi' }).click();
  await page.waitForURL(/\/movimenti\/[0-9a-f-]{36}$/);
  const [saved] = await entries(g.token);
  expect(saved.totalCents).toBe(2200);
  expect(byName(saved, (s) => s.amountCents)).toEqual({ Anna: 1200, Bruno: 1000 });

  // In modifica un movimento già a importi esatti riapre con i valori salvati, anche cambiando il totale.
  await page.getByRole('link', { name: 'Modifica' }).click();
  await expect(page.getByRole('radio', { name: 'Importi' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(quota(page, 'Anna')).toHaveValue('12,00');
  await expect(quota(page, 'Bruno')).toHaveValue('10,00');
  await page.getByLabel(/Importo/).fill('30');
  await expect(quota(page, 'Anna')).toHaveValue('12,00');
  await expect(quota(page, 'Bruno')).toHaveValue('10,00');
  // «Dividi in parti uguali» riparte dalla divisione del totale di adesso.
  await page.getByRole('button', { name: 'Dividi in parti uguali' }).click();
  await expect(quota(page, 'Anna')).toHaveValue('15,00');
  await expect(quota(page, 'Bruno')).toHaveValue('15,00');
});

test('valuta estera: anteprima del convertito, importo originale in elenco e dettaglio, modifica senza perdite', async ({
  page,
}) => {
  const g = await newGroup(`Valuta ${Date.now()}`, ['Anna', 'Bruno', 'Carla']);
  await enter(page, g.linkPath, 'Anna');
  await page.getByRole('link', { name: 'Nuovo movimento' }).click();
  await page.getByLabel('Descrizione').fill('Hotel a New York');
  await page.getByLabel(/Importo/).fill('100');
  await expect(page.getByLabel('Valuta')).toHaveValue('EUR');
  await page.getByLabel('Valuta').fill('usd');
  await expect(page.getByLabel('Valuta')).toHaveValue('USD');
  await page.getByLabel(/Cambio/).fill('0,9225');
  // 100,00 USD × 0,9225 = 92,25 €.
  await expect(page.getByTestId('converted')).toHaveText('= 92,25 €');

  // Quote esatte nella valuta originale, precompilate dalla divisione di 100,00 USD.
  await page.getByRole('radio', { name: 'Importi' }).click();
  await expect(quota(page, 'Anna')).toHaveValue('33,34');
  await quota(page, 'Anna').fill('33,33');
  await quota(page, 'Carla').fill('33,34');
  await expect(page.getByText('Tutto assegnato')).toBeVisible();
  await page.getByRole('button', { name: 'Aggiungi' }).click();
  await page.waitForURL(/\/movimenti\/[0-9a-f-]{36}$/);

  // Il server ha convertito: 92,25 € in tre quote da 30,75 €; gli importi originali restano salvati.
  const [saved] = await entries(g.token);
  expect(saved).toMatchObject({
    totalCents: 9225,
    originalCurrency: 'USD',
    originalTotalCents: 10000,
    exchangeRate: 0.9225,
  });
  expect(byName(saved, (s) => s.amountCents)).toEqual({ Anna: 3075, Bruno: 3075, Carla: 3075 });
  expect(byName(saved, (s) => s.originalAmountCents)).toEqual({
    Anna: 3333,
    Bruno: 3333,
    Carla: 3334,
  });

  // Dettaglio: originale accanto al convertito.
  await expect(page.getByTestId('original-amount')).toHaveText(
    '100,00 USD · 92,25 € (cambio 0,9225)',
  );
  await expect(page.locator('.shares__row', { hasText: 'Carla' })).toContainText('33,34 USD');
  await expect(page.locator('.shares__row', { hasText: 'Carla' })).toContainText('30,75 €');

  // Modifica senza cambiare nulla: stessi identici importi, solo la versione cresce.
  await page.getByRole('link', { name: 'Modifica' }).click();
  await expect(page.getByLabel(/Importo/)).toHaveValue('100,00');
  await expect(page.getByLabel('Valuta')).toHaveValue('USD');
  await expect(page.getByLabel(/Cambio/)).toHaveValue('0,9225');
  await expect(quota(page, 'Carla')).toHaveValue('33,34');
  await page.getByRole('button', { name: 'Salva modifiche' }).click();
  await page.waitForURL(/\/movimenti\/[0-9a-f-]{36}$/);
  await expect(page.getByText('Modifiche salvate.')).toBeVisible();
  const [again] = await entries(g.token);
  expect(again.version).toBe(saved.version + 1);
  expect({ ...again, version: 0, updatedAt: '' }).toEqual({ ...saved, version: 0, updatedAt: '' });

  // Elenco: importo originale insieme a quello convertito.
  await page.getByRole('link', { name: 'Movimenti' }).first().click();
  const row = page.locator('.entry', { hasText: 'Hotel a New York' });
  await expect(row.locator('.entry__amount')).toHaveText('92,25 €');
  await expect(row.locator('.entry__original')).toHaveText('100,00 USD');

  // Un altro movimento in USD: il cambio parte dall'ultimo usato.
  await page.getByRole('link', { name: 'Nuovo movimento' }).click();
  await page.getByLabel('Valuta').fill('USD');
  await expect(page.getByLabel(/Cambio/)).toHaveValue('0,9225');
  await expect(page.getByText('Ultimo cambio usato per USD')).toBeVisible();
});

test('conflitto di modifica: «Ricarica» e «Sovrascrivi comunque» nel form, eliminazione protetta nel dettaglio', async ({
  page,
  guard,
}) => {
  guard.allow(/409/);
  const g = await newGroup(`Conflitto ${Date.now()}`, ['Anna', 'Bruno']);
  const ids = await members(g.token);
  const e = await newExpense(g.token, 'Cena');
  await enter(page, g.linkPath, 'Anna');
  await page.goto(`/movimenti/${e.id}/modifica`);
  await expect(page.getByLabel('Descrizione')).toHaveValue('Cena');

  // Bruno modifica lo stesso movimento da un altro dispositivo mentre il form è aperto.
  await call(
    g.token,
    'PUT',
    `/api/entries/${e.id}`,
    expenseBody(ids, 'Cena (corretta da Bruno)', 3000),
  );
  await page.getByLabel('Descrizione').fill('Cena di Anna');
  await page.getByRole('button', { name: 'Salva modifiche' }).click();
  const alert = page.locator('.conflict');
  await expect(alert).toContainText('Qualcun altro ha modificato questo movimento');
  // Il form non ha perso nulla e sul server c'è ancora la versione di Bruno.
  await expect(page.getByLabel('Descrizione')).toHaveValue('Cena di Anna');
  expect((await entries(g.token))[0].description).toBe('Cena (corretta da Bruno)');

  // «Ricarica»: nel form arriva la versione di Bruno.
  await alert.getByRole('button', { name: 'Ricarica (perdi le tue modifiche)' }).click();
  await expect(page.getByLabel('Descrizione')).toHaveValue('Cena (corretta da Bruno)');
  await expect(page.getByLabel(/Importo/)).toHaveValue('30,00');
  await expect(alert).toHaveCount(0);

  // Secondo giro: stavolta Anna sovrascrive.
  await call(g.token, 'PUT', `/api/entries/${e.id}`, expenseBody(ids, 'Cena (ancora Bruno)', 4000));
  await page.getByLabel('Descrizione').fill('Cena, versione di Anna');
  await page.getByRole('button', { name: 'Salva modifiche' }).click();
  await alert.getByRole('button', { name: 'Sovrascrivi comunque' }).click();
  await page.waitForURL(new RegExp(`/movimenti/${e.id}$`));
  await expect(page.getByRole('heading', { name: 'Cena, versione di Anna' })).toBeVisible();
  const [saved] = await entries(g.token);
  expect(saved).toMatchObject({
    description: 'Cena, versione di Anna',
    totalCents: 3000,
    version: 4,
  });

  // Dettaglio: Bruno modifica, Anna prova a eliminare la versione vecchia → non si elimina, si vede quella nuova.
  await call(g.token, 'PUT', `/api/entries/${e.id}`, expenseBody(ids, 'Cena (Bruno, dopo)', 5000));
  await page.getByRole('button', { name: 'Elimina' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Elimina' }).click();
  await expect(page.getByText('modificato da qualcun altro: non è stato eliminato')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Cena (Bruno, dopo)' })).toBeVisible();
  expect((await entries(g.token))[0].deletedAt).toBeNull();
  // Vista la versione nuova, l'eliminazione passa.
  await page.getByRole('button', { name: 'Elimina' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Elimina' }).click();
  await expect(page.getByRole('button', { name: 'Ripristina' })).toBeVisible();
  expect((await entries(g.token))[0].deletedAt).not.toBeNull();
});

test("amministrazione: la valuta del gruppo si corregge accanto a «Rinomina», con l'avviso che non converte", async ({
  page,
  guard,
}) => {
  guard.allow(/409/);
  const name = `Etichetta ${Date.now()}`;
  const g = await newGroup(name, ['Anna', 'Bruno']);
  const ids = await members(g.token);
  // Un movimento in USD: il gruppo non potrà diventare USD.
  await call(g.token, 'POST', '/api/entries', {
    ...expenseBody(ids, 'Taxi', 2000),
    originalCurrency: 'USD',
    exchangeRate: 0.5,
  });

  await page.goto('/admin');
  await page.getByLabel('Token di amministrazione').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: 'Entra' }).click();
  const card = page.locator('.admin-group', { hasText: name });
  await expect(card).toContainText('· EUR ·');
  await card.getByRole('button', { name: 'Valuta' }).click();
  await expect(card.getByRole('note')).toContainText('gli importi non vengono convertiti');
  await expect(card.getByLabel('Nuova valuta')).toHaveValue('EUR');
  await expect(card.getByRole('button', { name: 'Salva la valuta' })).toBeDisabled();

  // Rifiutata: USD è la valuta originale di un movimento del gruppo.
  await card.getByLabel('Nuova valuta').fill('usd');
  await card.getByRole('button', { name: 'Salva la valuta' }).click();
  await expect(card.getByRole('alert')).toBeVisible();
  await expect(card).toContainText('· EUR ·');

  await card.getByLabel('Nuova valuta').fill('CHF');
  await card.getByRole('button', { name: 'Salva la valuta' }).click();
  await expect(card).toContainText('· CHF ·');
  await expect(card.getByLabel('Nuova valuta')).toHaveCount(0);
  // Solo l'etichetta: l'importo del movimento è lo stesso numero.
  const [taxi] = await entries(g.token);
  expect(taxi.totalCents).toBe(1000);
  const me = await call<{ group: { currency: string } }>(g.token, 'GET', '/api/me');
  expect(me.group.currency).toBe('CHF');
});
