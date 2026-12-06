import type { BrowserContext, CDPSession, Page } from '@playwright/test';
import { ADMIN_TOKEN, BASE_URL, expect, newGroup, test } from './helpers';

// Passkey (WebAuthn) con l'autenticatore virtuale di Chromium (protocollo CDP, dominio WebAuthn).
// Servono Passkeys__RpId=localhost e Passkeys__Origins=<indirizzo dell'API con "localhost"> sull'API:
// WebAuthn non accetta un indirizzo IP come RP ID, quindi queste pagine si aprono su http://localhost.
const ORIGIN = BASE_URL.replace('127.0.0.1', 'localhost');

async function passkeysEnabled(token: string): Promise<boolean> {
  const res = await fetch(`${BASE_URL}/api/passkeys`, { headers: { Authorization: `Bearer ${token}` } });
  return res.ok && ((await res.json()) as { enabled: boolean }).enabled;
}

interface Authenticator {
  cdp: CDPSession;
  id: string;
}

/** Autenticatore di piattaforma (come impronta o volto del dispositivo) che approva da solo le richieste. */
async function addAuthenticator(context: BrowserContext, page: Page): Promise<Authenticator> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, id: authenticatorId };
}

async function open(page: Page, linkPath: string): Promise<void> {
  await page.goto(ORIGIN + linkPath);
  await page.waitForURL('**/chi-sei');
}

test.describe('passkey', () => {
  test.beforeEach(async () => {
    const { token } = await newGroup(`Passkey sonda ${Date.now()}`);
    const enabled = await passkeysEnabled(token);
    // In CI la funzione deve essere configurata: senza, il test fallisce invece di essere saltato.
    if (process.env['E2E_REQUIRE_PASSKEYS']) expect(enabled, 'Passkeys__RpId non configurato sull’API').toBe(true);
    test.skip(!enabled, 'API senza Passkeys__RpId: le passkey non sono attive.');
  });

  test('proteggere il nome, eventi verificati, altro dispositivo con e senza passkey, reset dall’amministrazione', async ({
    browser,
    context,
    page,
    guard,
  }) => {
    const groupName = `Passkey e2e ${Date.now()}`;
    const group = await newGroup(groupName, ['Anna', 'Bruno']);

    // 1. Anna sceglie il suo nome e lo protegge con una passkey.
    const phone = await addAuthenticator(context, page);
    await open(page, group.linkPath);
    await page.getByRole('button', { name: 'Anna' }).click();
    await page.waitForURL('**/movimenti');
    await page.getByRole('link', { name: /Sei Anna/ }).click();
    await page.waitForURL('**/chi-sei');
    await page.getByLabel('Nome della passkey (facoltativo)').fill('Telefono');
    await page.getByRole('button', { name: 'Proteggi il mio nome con una passkey' }).click();
    await expect(page.getByText('Nome protetto: da adesso si usa solo con la passkey.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Anna.*protetto/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Nome protetto' })).toBeVisible();
    await expect(page.getByText('Telefono')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sei Anna, nome protetto da una passkey. Cambia' })).toBeVisible();

    // Il cookie della sessione verificata non è leggibile da JavaScript (HttpOnly).
    const cookies = await context.cookies(ORIGIN);
    const sessionCookie = cookies.find((c) => c.name.startsWith('pandacount-pk-'));
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe('Strict');
    expect(await page.evaluate(() => document.cookie)).toBe('');

    // 2. Le modifiche di Anna sono "verificate" nello storico; la gestione dei membri mostra il lucchetto.
    await page.goto(`${ORIGIN}/membri`);
    await expect(page.locator('.member-row', { hasText: 'Anna' }).getByText('protetto')).toBeVisible();
    await expect(page.locator('.member-row', { hasText: 'Bruno' }).getByText('protetto')).toHaveCount(0);
    await page.getByLabel('Nuovo membro').fill('Carla');
    await page.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(page.getByText('Membro aggiunto: Carla.')).toBeVisible();
    await page.goto(`${ORIGIN}/attivita`);
    const added = page.locator('.event', { hasText: 'ha aggiunto il membro' }).filter({ hasText: 'Carla' });
    await expect(added.getByText('verificato')).toBeVisible();
    await expect(page.locator('.event', { hasText: 'ha aggiunto una passkey per proteggere il nome' }).getByText('verificato')).toBeVisible();

    // 3. Un altro dispositivo con il link ma senza la passkey: Anna non si può scegliere, Bruno sì.
    const laptopContext = await browser.newContext();
    const laptop = await laptopContext.newPage();
    const laptopKey = await addAuthenticator(laptopContext, laptop);
    await open(laptop, group.linkPath);
    await expect(laptop.getByText('I nomi con il lucchetto sono protetti da una passkey')).toBeVisible();
    await laptop.getByRole('button', { name: /Anna.*protetto/ }).click();
    await expect(laptop.getByRole('alert')).toContainText('Nessuna passkey usata');
    await expect(laptop).toHaveURL(/chi-sei/);
    // Anche chiamando l'API a mano con il nome di Anna: 403, senza la sessione verificata.
    guard.allow(/403/);
    const forged = await laptop.evaluate(
      async ([token, memberId]) => {
        const res = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}`, 'X-PandaCount-Member': memberId } });
        return res.status;
      },
      [group.token, await memberId(group.token, 'Anna')],
    );
    expect(forged).toBe(403);
    await laptop.getByRole('button', { name: 'Bruno' }).click();
    await laptop.waitForURL('**/movimenti');
    await laptop.goto(`${ORIGIN}/membri`);
    await laptop.getByLabel('Nuovo membro').fill('Dario');
    await laptop.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(laptop.getByText('Membro aggiunto: Dario.')).toBeVisible();
    await laptop.goto(`${ORIGIN}/attivita`);
    const byBruno = laptop.locator('.event', { hasText: 'ha aggiunto il membro' }).filter({ hasText: 'Dario' });
    await expect(byBruno).toBeVisible();
    await expect(byBruno.getByText('verificato')).toHaveCount(0);

    // 4. La passkey si sincronizza sul secondo dispositivo (qui: copiata nell'autenticatore virtuale): ora Anna entra.
    const { credentials } = await phone.cdp.send('WebAuthn.getCredentials', { authenticatorId: phone.id });
    expect(credentials).toHaveLength(1);
    await laptopKey.cdp.send('WebAuthn.addCredential', { authenticatorId: laptopKey.id, credential: credentials[0] });
    await laptop.goto(`${ORIGIN}/chi-sei`);
    await laptop.getByRole('button', { name: /Anna.*protetto/ }).click();
    await laptop.waitForURL('**/movimenti');
    await expect(laptop.getByRole('link', { name: 'Sei Anna, nome protetto da una passkey. Cambia' })).toBeVisible();

    // 5. Amministrazione: azzera le passkey di Anna. Il nome torna libero e senza lucchetto.
    const admin = await laptopContext.newPage();
    await admin.goto(`${ORIGIN}/admin`);
    await admin.getByLabel('Token di amministrazione').fill(ADMIN_TOKEN);
    await admin.getByRole('button', { name: 'Entra' }).click();
    const card = admin.locator('.admin-group', { hasText: groupName });
    await card.getByRole('button', { name: 'Passkey' }).click();
    await expect(card.locator('.list__item', { hasText: 'Anna' }).getByText('1 passkey')).toBeVisible();
    await expect(card.locator('.list__item', { hasText: 'Bruno' }).getByText('non protetto')).toBeVisible();
    await card.getByRole('button', { name: 'Azzera le passkey di Anna' }).click();
    await admin.getByRole('dialog').getByRole('button', { name: 'Azzera le passkey' }).click();
    await expect(admin.getByText('Passkey di «Anna» azzerate.')).toBeVisible();
    await expect(card.locator('.list__item', { hasText: 'Anna' }).getByText('non protetto')).toBeVisible();

    const fresh = await browser.newContext();
    const visitor = await fresh.newPage();
    await open(visitor, group.linkPath);
    await expect(visitor.getByRole('button', { name: /protetto/ })).toHaveCount(0);
    await visitor.getByRole('button', { name: 'Anna' }).click();
    await visitor.waitForURL('**/movimenti');
    await visitor.goto(`${ORIGIN}/attivita`);
    await expect(visitor.locator('.event', { hasText: 'ha azzerato le passkey del nome' })).toContainText('admin');
    await fresh.close();
    await laptopContext.close();
  });

  test('senza passkey configurate sul server l’interfaccia non le propone', async ({ page }) => {
    const group = await newGroup(`Chiavi spente ${Date.now()}`, ['Anna']);
    await page.route('**/api/passkeys', (route) =>
      route.fulfill({ json: { enabled: false, protectedMemberIds: [], verifiedMemberId: null, sessionExpiresAt: null, passkeys: [] } }),
    );
    await open(page, group.linkPath);
    await page.getByRole('button', { name: 'Anna' }).click();
    await page.waitForURL('**/movimenti');
    await page.goto(`${ORIGIN}/chi-sei`);
    await expect(page.getByRole('button', { name: 'Sto solo guardando' })).toBeVisible();
    await expect(page.getByText(/passkey/i)).toHaveCount(0);
    await page.goto(`${ORIGIN}/membri`);
    await expect(page.getByText('La protezione dei nomi con passkey non è attiva su questo server.')).toBeVisible();
    await expect(page.getByRole('button', { name: /passkey/i })).toHaveCount(0);
  });
});

async function memberId(token: string, name: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/members`, { headers: { Authorization: `Bearer ${token}` } });
  const members = (await res.json()) as { id: string; name: string }[];
  return members.find((m) => m.name === name)!.id;
}
