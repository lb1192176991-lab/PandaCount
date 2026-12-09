import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, enter, expect, listEntries, newGroup, test } from './helpers';

// Annullamento delle modifiche dallo storico: dettaglio del movimento, pagina Attività (import compreso)
// e «Storico» dell'amministrazione con «Riporta il gruppo a una data». Dati sintetici.

interface Member {
  id: string;
  name: string;
}

interface AuditEvent {
  id: number;
  action: string;
  entityType: string;
  createdAt: string;
}

async function api<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const expense = (description: string, totalCents: number, paidBy: Member, members: Member[]) => ({
  date: '2026-12-01',
  type: 'expense',
  description,
  paidById: paidBy.id,
  totalCents,
  splitMode: 'equal',
  shares: members.map((m) => ({ memberId: m.id })),
});

const events = (token: string) =>
  api<{ items: AuditEvent[] }>('/api/audit?pageSize=500', token).then((r) => r.items);

/** Conferma nella finestra di dialogo dell'app. */
async function confirmDialog(page: Page, label: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: label, exact: true }).click();
  await expect(dialog).toBeHidden();
}

test("dettaglio: «Torna a com'era prima» riporta il movimento alla versione precedente e l'aggiunta annullata lo elimina", async ({
  page,
}) => {
  const g = await newGroup(`Annulla e2e ${Date.now()}`, ['Anna', 'Bruno']);
  const members = await api<Member[]>('/api/members', g.token);
  const anna = members.find((m) => m.name === 'Anna')!;
  const entry = await api<{ id: string }>(
    '/api/entries',
    g.token,
    'POST',
    expense('Cena', 1000, anna, members),
  );
  await api(
    `/api/entries/${entry.id}`,
    g.token,
    'PUT',
    expense('Cena carissima', 3000, anna, [anna]),
  );

  await enter(page, g.linkPath, 'Anna');
  await page.goto(`/movimenti/${entry.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Cena carissima' })).toBeVisible();
  const history = page.locator('app-entry-history .events > li');
  await expect(history).toHaveCount(2);

  // La voce più recente è la modifica: annullarla riporta descrizione, totale e quote di prima.
  await history.first().getByRole('button', { name: "Torna a com'era prima" }).click();
  await expect(page.getByRole('dialog')).toContainText(
    "Riportare «Cena carissima» a com'era prima?",
  );
  await confirmDialog(page, "Torna a com'era prima");
  await expect(page.getByRole('heading', { level: 1, name: 'Cena', exact: true })).toBeVisible();
  await expect(page.locator('.detail__amount')).toContainText('10,00');
  await expect(page.locator('.shares__row')).toHaveCount(2);
  await expect(history).toHaveCount(3);
  await expect(history.first()).toContainText("Anna ha riportato a com'era prima la spesa «Cena»");
  // Il confronto prima/dopo dell'annullamento.
  await expect(history.first().locator('.diff')).toContainText('30,00');
  await expect(history.first().locator('.diff')).toContainText('10,00');

  // La voce più vecchia è l'aggiunta: annullarla elimina il movimento (ripristinabile).
  await history.last().getByRole('button', { name: "Torna a com'era prima" }).click();
  await expect(page.getByRole('dialog')).toContainText("Annullare l'aggiunta di «Cena»?");
  await confirmDialog(page, 'Elimina il movimento');
  await expect(page.getByText('Movimento eliminato: non conta nei saldi.')).toBeVisible();
  await expect(history).toHaveCount(4);
  await expect(history.first()).toContainText('ha annullato una modifica: eliminato la spesa');
  expect((await listEntries(g.token)).totalCount).toBe(0);

  // Senza rete i pulsanti restano ma sono disattivati, come le altre modifiche.
  await page.context().setOffline(true);
  await expect(
    history.first().getByRole('button', { name: "Torna a com'era prima" }),
  ).toBeDisabled();
  await page.context().setOffline(false);
});

test("attività: «Annulla» su un'importazione elimina i suoi movimenti non modificati; i filtri restringono l'elenco", async ({
  page,
}) => {
  const g = await newGroup(`Annulla import e2e ${Date.now()}`, ['Anna']);
  const rows = JSON.parse(
    readFileSync(join(__dirname, 'fixtures', 'spese.json'), 'utf8'),
  ) as unknown;
  await api('/api/import/tricount', g.token, 'POST', rows);
  const imported = (await listEntries(g.token)).items;
  expect(imported.map((e) => e.description).sort()).toEqual(['Benzina', 'Spesa al mercato']);
  // «Benzina» viene modificata dopo l'import: l'annullamento la lascia stare.
  const members = await api<Member[]>('/api/members', g.token);
  const all = await api<{ items: { id: string; description: string }[] }>('/api/entries', g.token);
  const benzina = all.items.find((e) => e.description === 'Benzina')!;
  const anna = members.find((m) => m.name === 'Anna')!;
  await api(`/api/entries/${benzina.id}`, g.token, 'PUT', {
    ...expense('Benzina', 4000, anna, [anna]),
    date: '2026-11-03',
  });

  await enter(page, g.linkPath, 'Anna');
  await page.goto('/attivita');
  const list = page.locator('ol.card.events > li');
  const importRow = list.filter({ hasText: 'ha importato da Tricount' });
  await expect(importRow).toHaveCount(1);
  await importRow.getByRole('button', { name: /^Annulla/ }).click();
  await expect(page.getByRole('dialog')).toContainText("Annullare l'importazione");
  await confirmDialog(page, "Annulla l'importazione");
  await expect(page.locator('.toast')).toContainText('Annullato: 1 movimento eliminato');
  await expect(page.locator('.toast')).toContainText('1 elemento saltato');
  await expect(list.filter({ hasText: "ha annullato un'importazione" })).toHaveCount(1);
  expect((await listEntries(g.token)).items.map((e) => e.description)).toEqual(['Benzina']);
  // Bruno e Carla (creati dall'import) sono rimasti senza movimenti attivi: archiviati.
  const after = await api<{ name: string; isArchived: boolean }[]>('/api/members', g.token);
  expect(
    after
      .filter((m) => m.isArchived)
      .map((m) => m.name)
      .sort(),
  ).toEqual(['Bruno', 'Carla']);

  // Filtri: solo gli annullamenti (un movimento, due membri, il riepilogo).
  await page.getByRole('button', { name: /Filtri/ }).click();
  await page.getByLabel('Azione').selectOption('reverted');
  await expect(list).toHaveCount(4);
  await expect(page.getByRole('button', { name: /Filtri/ })).toContainText('1');
  // ...fatti da Anna, da domani: nessuno.
  await page.getByLabel('Fatta da').selectOption({ label: 'Anna' });
  await expect(list).toHaveCount(4);
  // «Domani» nel fuso del browser (Europe/Rome), non in quello di chi lancia i test: tra le 23 e mezzanotte UTC
  // il giorno di Roma è già quello dopo.
  const day = await page.evaluate(() => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  });
  await page.getByLabel('Dal', { exact: true }).fill(day);
  await expect(page.getByText('Nessuna attività.')).toBeVisible();
  await page.getByRole('button', { name: 'Azzera filtri' }).click();
  await expect(list.filter({ hasText: 'ha importato da Tricount' })).toHaveCount(1);
});

test('amministrazione: «Storico» con annulla per evento e «Riporta il gruppo a una data» con anteprima', async ({
  page,
}) => {
  const name = `Storico e2e ${Date.now()}`;
  const g = await newGroup(name, ['Anna', 'Bruno']);
  const members = await api<Member[]>('/api/members', g.token);
  const anna = members.find((m) => m.name === 'Anna')!;
  await api('/api/entries', g.token, 'POST', expense('Prima', 1000, anna, members));
  const mark = (await events(g.token))[0];
  // Dopo: un movimento nuovo, un membro nuovo mai usato e una modifica.
  await api('/api/entries', g.token, 'POST', expense('Dopo', 500, anna, members));
  await api('/api/members', g.token, 'POST', { name: 'Zoe' });
  const first = (
    await api<{ items: { id: string; description: string }[] }>('/api/entries', g.token)
  ).items.find((e) => e.description === 'Prima')!;
  await api(`/api/entries/${first.id}`, g.token, 'PUT', expense('Prima', 9900, anna, [anna]));

  // L'amministrazione rinomina il gruppo.
  const me = await api<{ group: { id: string } }>('/api/me', g.token);
  await api(`/api/admin/groups/${me.group.id}`, ADMIN_TOKEN, 'PUT', { name: `${name} bis` });

  await page.goto('/admin');
  await page.getByLabel('Token di amministrazione').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: 'Entra' }).click();
  // Il nome di prima è contenuto in quello nuovo: la scheda resta la stessa anche dopo l'annullamento.
  const card = page.locator('.admin-group', { hasText: name });
  await expect(card.getByRole('heading', { level: 2 })).toContainText(`${name} bis`);

  await card.getByRole('button', { name: 'Storico' }).click();
  const rows = card.locator('.admin-history .events > li');
  await expect(rows).toHaveCount(8); // gruppo, 2 membri, Prima, Dopo, Zoe, modifica, rinomina
  await expect(rows.first()).toContainText('admin ha modificato il gruppo');

  // «Annulla» sulla rinomina: il gruppo torna al nome di prima.
  await rows
    .first()
    .getByRole('button', { name: /^Annulla/ })
    .click();
  await confirmDialog(page, 'Annulla la modifica');
  await expect(card.getByRole('heading', { level: 2 })).toHaveText(name);
  await expect(rows).toHaveCount(9);
  await expect(rows.first()).toContainText('admin ha annullato una modifica del gruppo');

  // «Riporta il gruppo a qui» sull'evento del primo movimento: anteprima, poi conferma.
  const target = rows.filter({ hasText: 'ha aggiunto la spesa «Prima»' });
  await target.getByRole('button', { name: 'Riporta il gruppo a qui' }).click();
  const preview = card.getByTestId('revert-preview');
  await expect(preview).toContainText('1 movimento riportato a prima');
  await expect(preview).toContainText('1 movimento eliminato');
  await expect(preview).toContainText('1 membro eliminato');
  // L'anteprima non ha cambiato nulla.
  expect((await listEntries(g.token)).totalCount).toBe(2);
  expect(
    (await events(g.token)).filter(
      (e) => e.createdAt > mark.createdAt && e.action === 'reverted' && e.entityType !== 'group',
    ),
  ).toEqual([]);

  await preview.getByRole('button', { name: 'Riporta il gruppo a questa data' }).click();
  await confirmDialog(page, 'Riporta il gruppo');
  await expect(preview).toBeHidden();
  await expect(rows.first()).toContainText('admin ha riportato il gruppo al');
  const left = await api<{ items: { description: string; totalCents: number }[] }>(
    '/api/entries',
    g.token,
  );
  expect(left.items.map((e) => [e.description, e.totalCents])).toEqual([['Prima', 1000]]);
  expect((await api<Member[]>('/api/members', g.token)).map((m) => m.name)).toEqual([
    'Anna',
    'Bruno',
  ]);

  // Data scritta a mano (il secondo appena passato, dopo l'ultima modifica): non c'è più nulla da riportare.
  await page.waitForTimeout(1100);
  // L'ora si legge nel browser: il campo è nel suo fuso (Europe/Rome), non in quello di chi lancia i test.
  const local = await page.evaluate(() => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  });
  await card.getByLabel('Data e ora').fill(local);
  await card.getByRole('button', { name: 'Anteprima' }).click();
  await expect(preview).toContainText('Non cambierebbe nulla');
});
