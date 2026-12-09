import type { Page } from '@playwright/test';
import { BASE_URL, enter, expect, newGroup, test } from './helpers';

// «Novità dall'ultima visita»: badge su «Attività», avviso e segni nell'elenco dei movimenti, «Nuovo» e
// «Già visti» nella pagina Attività, anche senza rete. Dati sintetici: Anna, Bruno, Carla.

interface Member {
  id: string;
  name: string;
}

/** Chiamata all'API come un membro (l'header del membro decide l'autore nello storico). */
async function api<T>(
  path: string,
  token: string,
  as: Member | null,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
  if (as) headers['X-PandaCount-Member'] = as.id;
  const res = await fetch(BASE_URL + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const expense = (description: string, paidBy: Member, members: Member[]) => ({
  date: '2026-12-01',
  type: 'expense',
  description,
  paidById: paidBy.id,
  totalCents: 3000,
  splitMode: 'equal',
  shares: members.map((m) => ({ memberId: m.id })),
});

/** Aspetta che la prima sincronizzazione abbia fissato il segno dell'ultimo evento visto. */
async function markerSet(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          () => Object.keys(JSON.parse(localStorage.getItem('pandacount.seen') ?? '{}')).length,
        ),
      {
        timeout: 15_000,
      },
    )
    .toBe(1);
}

const row = (page: Page, description: string) =>
  page.locator('.entries > li', { has: page.locator('.entry__title', { hasText: description }) });

test("novità: badge, avviso e segni nell'elenco; Attività le mostra e le segna come viste, anche offline", async ({
  context,
  page,
  guard,
}) => {
  const g = await newGroup(`Novità e2e ${Date.now()}`, ['Anna', 'Bruno', 'Carla']);
  const members = await api<Member[]>('/api/members', g.token, null);
  const [anna, bruno, carla] = ['Anna', 'Bruno', 'Carla'].map((n) =>
    members.find((m) => m.name === n)!,
  );
  const pranzo = await api<{ id: string }>(
    '/api/entries',
    g.token,
    bruno,
    'POST',
    expense('Pranzo', bruno, [anna, bruno]),
  );

  // Prima visita: niente valanga di novità, anche se il gruppo ha già una storia.
  await enter(page, g.linkPath, 'Anna');
  await expect(page.getByText('Pranzo')).toBeVisible();
  await markerSet(page);
  await expect(page.locator('.news-banner')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Attività', exact: true })).toBeVisible();

  // Gli altri aggiungono due spese (una riguarda Anna); quella di Anna stessa non è una novità.
  await api('/api/entries', g.token, bruno, 'POST', expense('Cena', bruno, [anna, bruno]));
  await api('/api/entries', g.token, carla, 'POST', expense('Taxi', carla, [bruno, carla]));
  await api('/api/entries', g.token, anna, 'POST', expense('Gelato', anna, [anna, carla]));

  await page.reload();
  const banner = page.locator('.news-banner');
  await expect(banner).toContainText('2 novità da Carla e Bruno');
  await expect(banner).toContainText('1 movimento ti riguarda');
  await expect(page.getByRole('link', { name: 'Attività, 2 novità' })).toBeVisible();
  await expect(row(page, 'Cena').locator('.news-tag')).toHaveText('nuovo · ti riguarda');
  await expect(row(page, 'Taxi').locator('.news-tag')).toHaveText('nuovo');
  await expect(row(page, 'Gelato').locator('.news-tag')).toHaveCount(0);
  await expect(row(page, 'Pranzo').locator('.news-tag')).toHaveCount(0);

  // «Vedi»: in Attività le novità sono segnate per tutta la visita, il badge sparisce.
  await banner.getByRole('link', { name: 'Vedi le novità in Attività' }).click();
  await page.waitForURL('**/attivita');
  const events = page.locator('ol.events > li');
  await expect(events.first()).toContainText('Anna ha aggiunto la spesa «Gelato»');
  await expect(page.locator('.news-new')).toHaveCount(2);
  await expect(events.nth(1)).toContainText('Nuovo Carla ha aggiunto la spesa «Taxi»');
  await expect(events.nth(3)).toContainText('Già visti');
  await expect(events.nth(3)).toContainText('Bruno ha aggiunto la spesa «Pranzo»');
  await expect(page.getByRole('link', { name: 'Attività', exact: true })).toBeVisible();

  // Ricaricando, le stesse attività non sono più novità.
  await page.reload();
  await expect(events.first()).toContainText('Gelato');
  await expect(page.locator('.news-new')).toHaveCount(0);
  await expect(page.locator('.events__seen')).toHaveCount(0);
  await page.getByRole('link', { name: 'Movimenti' }).click();
  await expect(page.getByText('Taxi')).toBeVisible();
  await expect(page.locator('.news-banner')).toHaveCount(0);
  await expect(page.locator('.news-tag')).toHaveCount(0);

  // Una modifica altrui: «modificato»; «Segna come viste» toglie avviso e segni.
  await api(
    `/api/entries/${pranzo.id}`,
    g.token,
    carla,
    'PUT',
    expense('Pranzo al sacco', bruno, [anna, bruno]),
  );
  await page.reload();
  await expect(row(page, 'Pranzo al sacco').locator('.news-tag')).toHaveText(
    'modificato · ti riguarda',
  );
  await expect(page.locator('.news-banner')).toContainText('1 novità da Carla');
  await page.getByRole('button', { name: 'Segna come viste' }).click();
  await expect(page.locator('.news-banner')).toHaveCount(0);
  await expect(page.locator('.news-tag')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Attività', exact: true })).toBeVisible();

  // Senza rete: le novità arrivate con l'ultima sincronizzazione restano consultabili.
  await api('/api/entries', g.token, bruno, 'POST', expense('Benzina', bruno, [bruno, carla]));
  await page.reload();
  await expect(page.locator('.news-banner')).toContainText('1 novità da Bruno');
  guard.allow(/net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to load resource/);
  await context.setOffline(true);
  await page.getByRole('link', { name: 'Attività, 1 novità' }).click();
  await page.waitForURL('**/attivita');
  await expect(page.getByText('Senza rete si vedono le attività salvate')).toBeVisible();
  await expect(page.locator('.news-new')).toHaveCount(1);
  await expect(events.first()).toContainText('Nuovo Bruno ha aggiunto la spesa «Benzina»');
  await page.getByRole('link', { name: 'Movimenti' }).click();
  await expect(page.getByText('Benzina')).toBeVisible();
  await expect(page.locator('.news-banner')).toHaveCount(0);
  await context.setOffline(false);
});
