import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_TOKEN, expect, test } from './helpers';

const fixtures = join(__dirname, 'fixtures');

/** Saldi mostrati nella pagina /saldi: nome → importo come testo ("+5,00 €"). */
async function balances(page: import('@playwright/test').Page): Promise<Record<string, string>> {
  const rows = page.locator('.balance');
  await expect(rows.first()).toBeVisible();
  const out: Record<string, string> = {};
  for (const row of await rows.all()) {
    const name = (await row.locator('.balance__name').innerText()).replace(/\s*tu\s*$/, '').trim();
    out[name] = (await row.getByTestId('balance-amount').innerText())
      .replace(/[\u00A0\u202F]/g, ' ')
      .trim();
  }
  return out;
}

test('percorso principale: admin → link → import → saldi → nuovo movimento → modifica → elimina/ripristina → export', async ({
  browser,
  page,
}) => {
  // 1. Amministrazione: crea il gruppo e mostra il link (una sola volta).
  await page.goto('/admin');
  await page.getByLabel('Token di amministrazione').fill(ADMIN_TOKEN);
  await expect(page.getByLabel('Token di amministrazione')).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Entra' }).click();
  const groupName = `Vacanza e2e ${Date.now()}`;
  await page.getByLabel('Nuovo gruppo').fill(groupName);
  await page.getByRole('button', { name: 'Crea' }).click();
  const url = await page.getByTestId('group-link').inputValue();
  expect(url).toMatch(/\/g#[A-Za-z0-9_-]{43}$/);
  const token = url.split('#')[1];

  // 2. Un altro dispositivo apre il link: il token sparisce dalla barra, "Chi sei?" senza membri.
  const device = await browser.newContext();
  const p = await device.newPage();
  const problems: string[] = [];
  p.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  p.on('pageerror', (e) => problems.push(e.message));
  await p.goto(new URL(url).pathname + new URL(url).hash);
  await p.waitForURL('**/chi-sei');
  expect(p.url()).not.toContain(token);
  await p.getByRole('button', { name: 'Sto solo guardando' }).click();
  await p.waitForURL('**/movimenti');

  // 3. Import di spese e rimborsi insieme: anteprima, poi conferma.
  await p.goto('/importa');
  await p
    .locator('input[type=file]')
    .setInputFiles([join(fixtures, 'spese.json'), join(fixtures, 'rimborsi.json')]);
  const confirm = p.getByRole('button', { name: 'Importa 3 movimenti' });
  await expect(confirm).toBeVisible();
  await expect(p.getByText('Membri nuovi (3)')).toBeVisible();
  await confirm.click();
  await expect(p.getByRole('heading', { name: 'Importazione completata' })).toBeVisible();

  // 4. "Chi sei?": Anna. Saldi attesi: Anna +5, Bruno -5, Carla in pari.
  await p.goto('/chi-sei');
  await p.getByRole('button', { name: 'Anna' }).click();
  await p.waitForURL('**/movimenti');
  await p.goto('/saldi');
  expect(await balances(p)).toEqual({ Anna: '+5,00 €', Bruno: '-5,00 €', Carla: '0,00 €' });

  // 5. Nuovo movimento con resto: 10,00 € in parti uguali, il centesimo va al primo in ordine (Anna).
  await p.goto('/movimenti');
  await p.getByRole('link', { name: 'Nuovo movimento' }).click();
  await p.getByLabel('Descrizione').fill('Cena di prova');
  await p.getByLabel(/Importo/).fill('10,00');
  await expect(p.locator('.remainder')).toContainText('Resto di 1 cent: +1 cent a Anna');
  await p.getByRole('button', { name: 'Aggiungi' }).click();
  await p.waitForURL(/\/movimenti\/[0-9a-f-]{36}$/);
  const shares = p.locator('.shares__row');
  await expect(shares).toHaveCount(3);
  await expect(shares.filter({ hasText: 'Anna' })).toContainText('3,34');
  await expect(shares.filter({ hasText: 'Bruno' })).toContainText('3,33');

  // 6. Modifica: 12,00 €.
  await p.getByRole('link', { name: 'Modifica' }).click();
  await p.getByLabel(/Importo/).fill('12,00');
  await p.getByRole('button', { name: 'Salva modifiche' }).click();
  await p.waitForURL(/\/movimenti\/[0-9a-f-]{36}$/);
  await expect(p.locator('.payer__amount')).toContainText('12,00');

  // 7. Elimina (conferma con focus su "Annulla") e ripristina.
  await p.getByRole('button', { name: 'Elimina' }).click();
  const dialog = p.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Annulla' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Elimina' }).click();
  await expect(p.getByRole('button', { name: 'Ripristina' })).toBeVisible();
  await p.getByRole('button', { name: 'Ripristina' }).click();
  await expect(p.getByRole('link', { name: 'Modifica' })).toBeVisible();
  await p.goto('/saldi');
  // Anna ha pagato 12,00 per tre: +5 + 8 = +13; Bruno -5 -4 = -9; Carla -4.
  expect(await balances(p)).toEqual({ Anna: '+13,00 €', Bruno: '-9,00 €', Carla: '-4,00 €' });

  // 8. Export dei movimenti (fetch con Authorization, poi download del blob).
  await p.goto('/gruppo');
  const row = p.locator('.export-grid');
  const downloading = p.waitForEvent('download');
  await row.getByRole('button', { name: 'JSON' }).first().click();
  const download = await downloading;
  const exported = JSON.parse(readFileSync((await download.path())!, 'utf8')) as {
    description: string;
    type: string;
  }[];
  expect(exported.map((e) => e.description).sort()).toEqual([
    'Benzina',
    'Cena di prova',
    'Rimborso',
    'Spesa al mercato',
  ]);
  // I rimborsi escono come "reimbursement", compatibili con il formato di Tricount.
  expect(exported.find((e) => e.description === 'Rimborso')?.type).toBe('reimbursement');

  expect(problems).toEqual([]);
  await device.close();
});
