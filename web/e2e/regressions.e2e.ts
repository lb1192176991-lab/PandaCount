import { join } from 'node:path';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { enter, expect, listEntries, newGroup, test } from './helpers';

const GROUPS_KEY = 'pandacount.groups';

test("1. più schede: un link aperto in un'altra scheda non si perde", async ({ context }) => {
  const x = await newGroup('Gruppo X', ['Anna']);
  const y = await newGroup('Gruppo Y', ['Bruno']);
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto(x.linkPath);
  await a.waitForURL('**/chi-sei');
  await b.goto(y.linkPath);
  await b.waitForURL('**/chi-sei');
  // In A si risponde a "Chi sei?": lo storage deve tenere anche il gruppo Y aperto in B.
  await a.getByRole('button', { name: 'Anna' }).click();
  await a.waitForURL('**/movimenti');
  const saved = await a.evaluate(
    (k) => JSON.parse(localStorage.getItem(k) ?? '[]') as { name: string; token: string }[],
    GROUPS_KEY,
  );
  expect(saved.map((g) => g.name).sort()).toEqual(['Gruppo X', 'Gruppo Y']);
  expect(saved.find((g) => g.name === 'Gruppo Y')?.token).toBe(y.token);
});

test("2. import: cambiando file durante l'analisi si importano solo i file dell'anteprima mostrata", async ({
  page,
}) => {
  const g = await newGroup('Import e2e');
  const dir = mkdtempSync(join(tmpdir(), 'pandacount-e2e-'));
  const row = (date: string, description: string) => ({
    date,
    type: 'expense',
    description,
    category: 'UNCATEGORIZED',
    paid_by: 'Zeta',
    total: 10,
    shares: { Zeta: 5, Ypsilon: 5 },
  });
  writeFileSync(join(dir, 'uno.json'), JSON.stringify([row('2026-01-01', 'uno')]));
  writeFileSync(
    join(dir, 'tre.json'),
    JSON.stringify([row('2026-01-02', 'a'), row('2026-01-03', 'b'), row('2026-01-04', 'c')]),
  );
  await enter(page, g.linkPath, null);
  await page.goto('/importa');
  let first = true;
  await page.route('**/api/import/tricount**', async (route) => {
    // La prima anteprima arriva dopo la seconda.
    if (first) {
      first = false;
      await new Promise((r) => setTimeout(r, 2000));
    }
    await route.continue();
  });
  const input = page.locator('input[type=file]');
  await input.setInputFiles(join(dir, 'uno.json'));
  await input.setInputFiles(join(dir, 'tre.json'));
  await expect(page.getByRole('button', { name: 'Importa 3 movimenti' })).toBeVisible();
  await page.waitForTimeout(2500); // la risposta vecchia arriva e va scartata
  await expect(page.getByRole('button', { name: 'Importa 3 movimenti' })).toBeVisible();
  await page.getByRole('button', { name: 'Importa 3 movimenti' }).click();
  await expect(page.getByRole('heading', { name: 'Importazione completata' })).toBeVisible();
  const entries = await listEntries(g.token);
  expect(entries.items.map((e) => e.description).sort()).toEqual(['a', 'b', 'c']);
});

test('3. nuovo movimento: gruppo senza membri ed errore di caricamento', async ({
  page,
  guard,
}) => {
  const g = await newGroup('Vuoto e2e');
  await enter(page, g.linkPath, null);
  await page.getByRole('link', { name: 'Nuovo movimento' }).click();
  await expect(page.getByText('Aggiungi prima un membro')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Aggiungi un membro' })).toHaveAttribute(
    'href',
    '/membri',
  );

  // /api/members non risponde: errore con "Riprova", che funziona quando la rete torna.
  guard.allow(/Failed to load resource/);
  await page.route('**/api/members**', (r) => r.abort());
  await page.goto('/movimenti/nuovo');
  await expect(page.getByRole('button', { name: 'Riprova' })).toBeVisible();
  await expect(page.getByText('Connessione non riuscita')).toBeVisible();
  await page.unroute('**/api/members**');
  await page.getByRole('button', { name: 'Riprova' }).click();
  await expect(page.getByText('Aggiungi prima un membro')).toBeVisible();
});

test('4. link: incollato nella stessa scheda su /g, mancante, rifiutato, errore di rete', async ({
  page,
  guard,
}) => {
  const g = await newGroup('Hash e2e', ['Anna']);
  guard.allow(/status of 401|Failed to load resource/);

  // Mancante: /g senza fragment.
  await page.goto('/g');
  await expect(page.getByRole('heading', { name: 'Manca il link del gruppo' })).toBeVisible();

  // Rifiutato: token plausibile ma sconosciuto (401) e fragment malformato.
  await page.goto('/g#' + 'A'.repeat(43));
  await expect(page.getByRole('heading', { name: 'Link non valido o revocato' })).toBeVisible();
  expect(page.url()).toMatch(/\/g$/);
  await page.goto('/g#<script>');
  await expect(page.getByRole('heading', { name: 'Link non valido o revocato' })).toBeVisible();

  // Il link vero incollato nella stessa scheda (stesso documento: solo hashchange).
  await page.goto(g.linkPath);
  await page.waitForURL('**/chi-sei');
  expect(page.url()).not.toContain(g.token);
  expect(await page.evaluate(() => location.hash)).toBe('');

  // Errore di rete su /api/me: non è "link non valido", si può riprovare.
  const fresh = await page.context().browser()!.newContext();
  const p = await fresh.newPage();
  await p.route('**/api/me', (r) => r.abort());
  await p.goto(g.linkPath);
  await expect(p.getByRole('heading', { name: 'Impossibile aprire il gruppo' })).toBeVisible();
  await expect(p.getByText('Connessione non riuscita')).toBeVisible();
  expect(p.url()).not.toContain(g.token);
  await p.unroute('**/api/me');
  await p.getByRole('button', { name: 'Riprova' }).click();
  await p.waitForURL('**/chi-sei');
  await fresh.close();
});

test('15. benvenuto: link incollato a mano (PWA), mai in un URL', async ({ page }) => {
  const g = await newGroup('Incolla e2e', ['Anna']);
  await page.goto('/');
  await page.getByLabel('Incolla il link del gruppo').fill('non è un link');
  await page.getByRole('button', { name: 'Apri il gruppo' }).click();
  await expect(page.getByText('Questo non sembra un link di PandaCount')).toBeVisible();
  await page
    .getByLabel('Incolla il link del gruppo')
    .fill(`https://conti.example.org${g.linkPath}`);
  await page.getByRole('button', { name: 'Apri il gruppo' }).click();
  await page.waitForURL('**/chi-sei');
  expect(page.url()).not.toContain(g.token);
});
