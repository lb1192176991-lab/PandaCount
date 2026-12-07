import { readFileSync, writeFileSync } from 'node:fs';
import { type Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, enter, expect, listEntries, newGroup, test } from './helpers';

// Backup e ripristino completo di un gruppo da /admin. Dati sintetici.

async function adminApi<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

interface AdminGroup {
  id: string;
  name: string;
}

async function addExpense(token: string, description: string, totalCents: number): Promise<void> {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const members = (await (await fetch(`${BASE_URL}/api/members`, { headers })).json()) as {
    id: string;
  }[];
  const res = await fetch(`${BASE_URL}/api/entries`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      date: '2026-12-01',
      type: 'expense',
      description,
      paidById: members[0].id,
      totalCents,
      splitMode: 'equal',
      shares: members.map((m) => ({ memberId: m.id })),
    }),
  });
  if (!res.ok) throw new Error(`POST /api/entries → ${res.status} ${await res.text()}`);
}

async function login(page: Page): Promise<void> {
  await page.goto('/admin');
  await page.getByLabel('Token di amministrazione').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: 'Entra' }).click();
  await expect(page.getByRole('heading', { name: 'Backup e ripristino' })).toBeVisible();
}

test('backup da /admin, ripristino rifiutato se il gruppo esiste, copia con id nuovi e ripristino con gli stessi id', async ({
  page,
  guard,
}, testInfo) => {
  const name = `Backup e2e ${Date.now()}`;
  const group = await newGroup(name, ['Anna', 'Bruno']);
  await addExpense(group.token, 'Pizza del backup', 3001);
  const original = (await adminApi<AdminGroup[]>('/api/admin/groups')).find(
    (g) => g.name === name,
  )!;

  await login(page);
  const backup = page.locator('app-admin-backup');

  // --- Scarica backup ---
  await backup.getByLabel('Gruppo da salvare').selectOption({ label: name });
  const downloadPromise = page.waitForEvent('download');
  await backup.getByRole('button', { name: 'Scarica backup' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^pandacount-backup-[0-9a-f]{8}-\d{8}-\d{4}\.json$/);
  const file = testInfo.outputPath('backup.json');
  await download.saveAs(file);
  const text = readFileSync(file, 'utf8');
  const json = JSON.parse(text) as {
    format: string;
    formatVersion: number;
    group: { id: string; name: string };
    members: { name: string }[];
    entries: { description: string; version: number }[];
    auditEvents: unknown[];
  };
  expect(json.format).toBe('pandacount-backup');
  expect(json.formatVersion).toBe(1);
  expect(json.group).toMatchObject({ id: original.id, name });
  expect(json.members.map((m) => m.name).sort()).toEqual(['Anna', 'Bruno']);
  expect(json.entries).toMatchObject([{ description: 'Pizza del backup', version: 1 }]);
  expect(json.auditEvents.length).toBeGreaterThanOrEqual(4);
  // Il link del gruppo non è nel file.
  expect(text).not.toContain(group.token);

  // --- Il gruppo esiste già: serve «come copia» ---
  guard.allow(/409/);
  await backup.getByLabel('Ripristina da backup').setInputFiles(file);
  await backup.getByRole('button', { name: 'Ripristina', exact: true }).click();
  await expect(backup.getByRole('alert')).toContainText('esiste già in questa istanza');
  await expect(backup.getByTestId('restored-link')).toHaveCount(0);

  await backup.getByLabel('Ripristina come copia (id nuovi)').check();
  await backup.getByRole('button', { name: 'Ripristina', exact: true }).click();
  await expect(
    backup.getByRole('heading', { name: `Ripristinato «${name} (copia)»` }),
  ).toBeVisible();
  await expect(backup.getByRole('status')).toContainText('2 membri, 1 movimento');
  await expect(backup.getByRole('status')).toContainText('i nomi protetti sono tornati liberi');
  const copyLink = await backup.getByTestId('restored-link').inputValue();
  expect(copyLink).toMatch(/\/g#[A-Za-z0-9_-]{43}$/);
  expect(copyLink).not.toContain(group.token);
  // L'elenco dei gruppi si aggiorna da solo.
  await expect(page.getByRole('heading', { name: `${name} (copia)`, exact: true })).toBeVisible();

  // La copia ha gli stessi movimenti ma è un altro gruppo: l'originale non cambia.
  const copyToken = copyLink.split('#')[1];
  expect((await listEntries(copyToken)).items.map((e) => e.description)).toEqual([
    'Pizza del backup',
  ]);
  await addExpense(copyToken, 'Solo nella copia', 500);
  expect((await listEntries(group.token)).totalCount).toBe(1);

  // --- File che non è un backup valido: messaggi chiari, nulla di ripristinato ---
  guard.allow(/400/);
  const broken = testInfo.outputPath('rotto.json');
  const bad = JSON.parse(text) as { entries: { totalCents: number }[] };
  bad.entries[0].totalCents = 9999;
  writeFileSync(broken, JSON.stringify(bad));
  await backup.getByLabel('Ripristina da backup').setInputFiles(broken);
  await backup.getByRole('button', { name: 'Ripristina', exact: true }).click();
  await expect(backup.getByRole('alert')).toContainText('non è un backup valido');
  await expect(backup.getByRole('alert')).toContainText('Movimento 1: la somma delle quote');
  await expect(backup.getByTestId('restored-link')).toHaveCount(0);

  const notBackup = testInfo.outputPath('altro.json');
  writeFileSync(notBackup, '[{"date":"2026-12-01"}]');
  await backup.getByLabel('Ripristina da backup').setInputFiles(notBackup);
  await backup.getByRole('button', { name: 'Ripristina', exact: true }).click();
  await expect(backup.getByRole('alert')).toContainText('non è un backup di PandaCount');

  // --- Eliminato l'originale, lo stesso file torna con gli stessi id e un link nuovo ---
  await adminApi(`/api/admin/groups/${original.id}`, 'DELETE', { confirmName: name });
  await backup.getByLabel('Ripristina come copia (id nuovi)').uncheck();
  await backup.getByLabel('Ripristina da backup').setInputFiles(file);
  await backup.getByRole('button', { name: 'Ripristina', exact: true }).click();
  await expect(backup.getByRole('heading', { name: `Ripristinato «${name}»` })).toBeVisible();
  const restoredLink = await backup.getByTestId('restored-link').inputValue();
  const restored = (await adminApi<AdminGroup[]>('/api/admin/groups')).find(
    (g) => g.name === name,
  )!;
  expect(restored.id).toBe(original.id);
  expect(restoredLink).not.toContain(group.token);

  // Il link nuovo apre il gruppo ripristinato, con i suoi movimenti e lo storico; quello vecchio no.
  await enter(page, new URL(restoredLink).pathname + new URL(restoredLink).hash, 'Anna');
  await expect(page.getByText('Pizza del backup')).toBeVisible();
  await expect(page.getByText('Solo nella copia')).toHaveCount(0);
  const oldLink = await fetch(`${BASE_URL}/api/me`, {
    headers: { Authorization: `Bearer ${group.token}` },
  });
  expect(oldLink.status).toBe(401);
});
