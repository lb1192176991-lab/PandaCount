import type { BrowserContext, Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, type Guard, enter, expect, test } from './helpers';

// PWA: service worker, dati consultabili offline (IndexedDB), pulizia, avviso di versione nuova.
// Dati sintetici: Anna, Bruno, Carla.

async function call<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

interface TestGroup {
  id: string;
  token: string;
  linkPath: string;
  members: Record<string, string>;
}

/** Gruppo con membri e spese (pagate dal primo membro, divise in parti uguali tra tutti). */
async function groupWith(
  name: string,
  members: string[],
  expenses: [description: string, cents: number, date: string][],
): Promise<TestGroup> {
  const created = await call<{ group: { id: string }; link: { linkPath: string } }>(
    '/api/admin/groups',
    ADMIN_TOKEN,
    'POST',
    {
      name: `${name} ${Date.now()}`,
      currency: 'EUR',
    },
  );
  const token = created.link.linkPath.split('#')[1];
  const ids: Record<string, string> = {};
  for (const m of members)
    ids[m] = (await call<{ id: string }>('/api/members', token, 'POST', { name: m })).id;
  const group = { id: created.group.id, token, linkPath: created.link.linkPath, members: ids };
  for (const [description, cents, date] of expenses)
    await addExpense(group, description, cents, date);
  return group;
}

async function addExpense(
  g: TestGroup,
  description: string,
  totalCents: number,
  date: string,
): Promise<void> {
  const ids = Object.values(g.members);
  await call('/api/entries', g.token, 'POST', {
    date,
    type: 'expense',
    description,
    paidById: ids[0],
    totalCents,
    splitMode: 'equal',
    shares: ids.map((memberId) => ({ memberId })),
  });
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
          const missing = wanted.filter((u) => !cached.has(u));
          return missing.length ? `mancano ${missing.length} file` : 'ok';
        }),
      { timeout: 30_000 },
    )
    .toBe('ok');
}

/** Dati salvati in IndexedDB: groupId → numero di movimenti. */
function savedGroups(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const name = 'pandacount-offline';
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return {};
    return new Promise<Record<string, number>>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const out: Record<string, number> = {};
        const tx = db.transaction(['groups', 'entries']);
        const groups = tx.objectStore('groups').getAllKeys();
        groups.onsuccess = () => {
          for (const key of groups.result) out[String(key)] = 0;
        };
        const entries = tx.objectStore('entries').getAll();
        entries.onsuccess = () => {
          for (const r of entries.result as { groupId: string }[])
            out[r.groupId] = (out[r.groupId] ?? 0) + 1;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(out);
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  });
}

async function synced(page: Page, groupId: string, entries: number): Promise<void> {
  await expect
    .poll(async () => (await savedGroups(page))[groupId], { timeout: 15_000 })
    .toBe(entries);
}

/** Senza rete le chiamate all'API falliscono: è il caso che si sta provando. */
function allowNetworkErrors(guard: Guard): void {
  guard.allow(/net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to load resource/);
}

async function goOffline(context: BrowserContext): Promise<void> {
  await context.setOffline(true);
}

test("offline: l'app si apre e mostra movimenti e saldi dell'ultima sincronizzazione, in sola lettura; poi torna online", async ({
  context,
  page,
  guard,
}) => {
  const g = await groupWith(
    'Offline e2e',
    ['Anna', 'Bruno', 'Carla'],
    [
      ['Cena al rifugio', 9000, '2026-12-01'],
      ['Benzina', 4500, '2026-12-02'],
      ['Skipass', 12000, '2026-11-28'],
    ],
  );
  await enter(page, g.linkPath, 'Anna');
  await expect(page.getByText('Cena al rifugio')).toBeVisible();
  // In rete: nessun avviso, il pulsante per aggiungere è un link attivo.
  await expect(page.getByText('Sei offline')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Nuovo movimento' })).toBeVisible();
  await synced(page, g.id, 3);
  await appCached(page);

  // Niente rete: l'app si riapre dal service worker e i dati arrivano dal dispositivo.
  allowNetworkErrors(guard);
  await goOffline(context);
  await page.reload();
  await expect(page).toHaveURL(/\/movimenti$/);
  const banner = page.locator('#offline-banner');
  await expect(banner).toContainText('Sei offline');
  await expect(banner).toContainText(/Aggiornato il \d{1,2} \w+ \d{4}/);
  await expect(page.getByText('Cena al rifugio')).toBeVisible();
  await expect(page.getByText('Benzina')).toBeVisible();
  await expect(page.getByText('Skipass')).toBeVisible();
  // Il proprio saldo: Anna ha pagato 255,00 € e la sua parte è 85,00 €.
  await expect(page.locator('.summary__amount')).toHaveText(/\+170,00/);
  // Totali del mese calcolati sul dispositivo.
  await expect(page.locator('.month__head', { hasText: 'Dicembre 2026' })).toContainText('135,00');

  // Ricerca e filtri applicati sul dispositivo.
  await page.getByRole('searchbox').fill('benz');
  await expect(page.getByText('Benzina')).toBeVisible();
  await expect(page.getByText('Cena al rifugio')).toHaveCount(0);
  await page.getByRole('searchbox').fill('niente di simile');
  await expect(page.getByText('Nessun movimento corrisponde alla ricerca.')).toBeVisible();
  await page.getByRole('searchbox').fill('');
  await page.getByRole('button', { name: 'Filtri' }).click();
  await page.getByLabel('Dal').fill('2026-12-02');
  await expect(page.getByText('Benzina')).toBeVisible();
  await expect(page.getByText('Cena al rifugio')).toHaveCount(0);
  await expect(page.getByText('Skipass')).toHaveCount(0);
  await page.getByRole('button', { name: 'Azzera filtri' }).click();
  await expect(page.getByText('Skipass')).toBeVisible();

  // Sola lettura: i pulsanti di modifica ci sono ma sono disattivati, con la spiegazione.
  await expect(page.getByRole('link', { name: 'Nuovo movimento' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Nuovo movimento' })).toBeDisabled();
  await expect(banner).toContainText('Le modifiche si possono fare quando torna la rete.');
  await page.getByText('Cena al rifugio').click();
  await expect(page.getByRole('heading', { name: 'Cena al rifugio' })).toBeVisible();
  await expect(page.locator('.detail__amount')).toHaveText(/90,00/);
  await expect(page.getByRole('button', { name: 'Modifica' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Elimina' })).toBeDisabled();
  await expect(
    page.getByText('Sei offline: le modifiche si possono fare quando torna la rete.'),
  ).toBeVisible();
  await expect(page.getByText('ha aggiunto la spesa')).toBeVisible();

  // Saldi e rimborsi suggeriti dell'ultima sincronizzazione.
  await page.getByRole('link', { name: 'Saldi' }).first().click();
  await expect(
    page.locator('.balance', { hasText: 'Anna' }).getByTestId('balance-amount'),
  ).toHaveText(/\+170,00/);
  await expect(
    page.locator('.balance', { hasText: 'Bruno' }).getByTestId('balance-amount'),
  ).toHaveText(/85,00/);
  await expect(page.locator('.settlement')).toHaveCount(2);
  for (const b of await page.getByRole('button', { name: 'Segna come pagato' }).all())
    await expect(b).toBeDisabled();

  // Membri e attività.
  await page.getByRole('link', { name: 'Membri' }).click();
  await expect(page.locator('.member-row')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Aggiungi' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Rinomina Bruno' })).toBeDisabled();
  await page.getByRole('link', { name: 'Attività' }).first().click();
  await expect(page.getByText('Skipass')).toBeVisible();
  await expect(page.getByText('Senza rete si vedono le attività salvate')).toBeVisible();

  // Anche aprendo l'app da zero (nuova scheda) senza rete.
  const second = await context.newPage();
  await second.goto('/');
  await expect(second).toHaveURL(/\/movimenti$/);
  await expect(second.getByText('Cena al rifugio')).toBeVisible();
  await expect(second.locator('#offline-banner')).toContainText('Sei offline');
  await second.close();

  // Torna la rete: nel frattempo qualcun altro ha aggiunto una spesa.
  await addExpense(g, 'Colazione', 1500, '2026-12-03');
  await page.getByRole('link', { name: 'Movimenti' }).first().click();
  await expect(page.getByText('Colazione')).toHaveCount(0);
  await context.setOffline(false);
  await expect(page.getByText('Colazione')).toBeVisible();
  await expect(page.locator('#offline-banner')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Nuovo movimento' })).toBeVisible();
  await expect(page.locator('.summary__amount')).toHaveText(/\+180,00/);
  // E la copia sul dispositivo si aggiorna.
  await synced(page, g.id, 4);
});

test("nessuna risposta di /api in Cache Storage; il service worker ha in cache solo i file dell'app", async ({
  page,
}) => {
  const g = await groupWith('Cache e2e', ['Anna', 'Bruno'], [['Pranzo', 3000, '2026-12-04']]);
  await enter(page, g.linkPath, 'Anna');
  await synced(page, g.id, 1);
  await appCached(page);
  // Con il service worker già attivo: altre chiamate all'API e alle pagine.
  await page.reload();
  await expect(page.getByText('Pranzo')).toBeVisible();
  await page.getByRole('link', { name: 'Saldi' }).first().click();
  await expect(page.locator('.balance').first()).toBeVisible();
  await page.getByRole('link', { name: 'Attività' }).first().click();
  await expect(page.getByText('Pranzo')).toBeVisible();
  await page.goto('/gruppo');
  await expect(page.getByRole('heading', { name: 'Esporta' })).toBeVisible();

  const cached = await page.evaluate(async () => {
    const out: { url: string; body: string }[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys())
        out.push({ url: req.url, body: (await (await cache.match(req))?.text()) ?? '' });
    }
    return out;
  });
  const paths = cached.map((c) => new URL(c.url).pathname);
  expect(paths).toContain('/index.html');
  expect(paths.some((p) => /^\/main-.*\.js$/.test(p))).toBe(true);
  expect(paths.filter((p) => p.startsWith('/api') || p.startsWith('/healthz'))).toEqual([]);
  // Né il token né i dati del gruppo, sotto nessun URL.
  for (const c of cached) {
    expect(c.body.includes(g.token), c.url).toBe(false);
    expect(c.body.includes('Pranzo'), c.url).toBe(false);
  }
});

test('gruppi separati sul dispositivo; «Rimuovi dal dispositivo» elimina i dati offline del gruppo', async ({
  page,
}) => {
  const a = await groupWith(
    'Montagna e2e',
    ['Anna', 'Bruno'],
    [
      ['Rifugio', 5000, '2026-12-01'],
      ['Funivia', 2000, '2026-12-02'],
    ],
  );
  const b = await groupWith('Mare e2e', ['Carla', 'Bruno'], [['Ombrellone', 3000, '2026-08-10']]);
  await enter(page, a.linkPath, 'Anna');
  await synced(page, a.id, 2);
  await enter(page, b.linkPath, 'Carla');
  await expect(page.getByText('Ombrellone')).toBeVisible();
  await synced(page, b.id, 1);
  expect(await savedGroups(page)).toEqual({ [a.id]: 2, [b.id]: 1 });

  // Si rimuove il gruppo aperto (Mare): restano solo i dati di Montagna.
  await page.goto('/gruppo');
  await page.getByRole('button', { name: 'Rimuovi questo gruppo dal dispositivo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Rimuovi' }).click();
  await page.waitForURL('**/movimenti');
  await expect(page.getByText('Rifugio')).toBeVisible();
  await expect.poll(() => savedGroups(page)).toEqual({ [a.id]: 2 });

  // Rimosso anche l'ultimo: sul dispositivo non resta nulla.
  await page.goto('/gruppo');
  await page.getByRole('button', { name: 'Rimuovi questo gruppo dal dispositivo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Rimuovi' }).click();
  await expect(page.getByRole('heading', { name: 'PandaCount' })).toBeVisible();
  await expect.poll(() => savedGroups(page)).toEqual({});
});

test('link revocato (401): i dati offline del gruppo vengono eliminati', async ({
  page,
  guard,
}) => {
  const g = await groupWith('Revoca e2e', ['Anna', 'Bruno'], [['Taxi', 2500, '2026-12-05']]);
  await enter(page, g.linkPath, 'Anna');
  await synced(page, g.id, 1);

  await call(`/api/admin/groups/${g.id}/rotate-token`, ADMIN_TOKEN, 'POST');
  guard.allow(/401/);
  await page.reload();
  await page.waitForURL('**/link-non-valido');
  await expect.poll(() => savedGroups(page)).toEqual({});
});

test("versione nuova: compare l'avviso con il pulsante per ricaricare, senza ricaricare da soli", async ({
  context,
  page,
}) => {
  const g = await groupWith('Aggiornamento e2e', ['Anna'], [['Pane', 300, '2026-12-05']]);
  await enter(page, g.linkPath, 'Anna');
  await appCached(page);
  await expect(page.getByText('È disponibile una versione nuova.')).toHaveCount(0);

  // Un nuovo deploy: ngsw.json cambia (qui solo i dati dell'app, i file restano gli stessi).
  await context.route('**/ngsw.json*', async (route) => {
    const response = await route.fetch();
    const manifest = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...manifest, appData: { e2e: 'versione nuova' } } });
  });
  // Il service worker controlla gli aggiornamenti quando si apre l'app.
  await page.reload();
  await page.getByRole('link', { name: 'Nuovo movimento' }).click();
  await page.getByLabel('Descrizione').fill('Form compilato a metà');
  const notice = page.locator('.update');
  await expect(notice).toContainText('È disponibile una versione nuova.', { timeout: 30_000 });
  // Nessun ricaricamento automatico: il form è ancora lì.
  await expect(page.getByLabel('Descrizione')).toHaveValue('Form compilato a metà');

  await notice.getByRole('button', { name: 'Ricarica' }).click();
  await expect(page.getByLabel('Descrizione')).toHaveValue('');
  await expect(page.locator('.update')).toHaveCount(0);
});
