import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN, env } from './stack.mjs';

test.describe.configure({ mode: 'serial' });

const here = dirname(fileURLToPath(import.meta.url));
const PHONE = '+260970000001';
const STAFF = { email: 'staff@example.test', name: 'Test Staff' };
let PASSWORD = `E2e-${randomUUID()}`;
const inbound = (...texts) =>
  execFileSync(process.execPath, [join(here, 'inbound.cjs'), PHONE, ...texts], {
    env,
    cwd: join(here, '../apps/api'),
    stdio: ['ignore', 'pipe', 'inherit'],
  });

/** The 6-digit code an authenticator app shows (RFC 6238, Keycloak's settings). */
function totp(base32) {
  const bits = [...base32.replace(/\s/g, '')]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const submit = (page) => page.locator('input[type=submit], button[type=submit]').first().click();

/** First sign-in: temporary password, authenticator app, own password. */
async function firstSignIn(page, email, temporary) {
  await page.goto('/dashboard');
  await page.locator('#username').fill(email);
  await page.locator('#password').fill(temporary);
  await submit(page);
  const code = page.locator('#totp');
  const fresh = page.locator('#password-new');
  for (let step = 0; step < 2; step++) {
    await expect(code.or(fresh)).toBeVisible();
    if (await code.isVisible()) {
      await page.locator('#mode-manual').click();
      const secret = (await page.locator('#kc-totp-secret-key').innerText()).trim();
      await page.locator('#totp').fill(totp(secret));
      await page.locator('#userLabel').fill('e2e');
      await page.locator('#saveTOTPBtn').click();
      await expect(code).toBeHidden();
    } else {
      await fresh.fill(PASSWORD);
      await page.locator('#password-confirm').fill(PASSWORD);
      await submit(page);
      await expect(fresh).toBeHidden();
    }
  }
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/Test/);
}

let admin;
let staff;
const problems = [];
const open = async (browser) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (error) => problems.push(error.message));
  return page;
};

test.beforeAll(async ({ browser }) => {
  admin = await open(browser);
  staff = await open(browser);
});

test('the first administrator signs in and sets up two-step sign-in', async () => {
  await firstSignIn(admin, ADMIN.email, process.env.E2E_ADMIN_PASSWORD);
});

test('the administrator adds a field agent and a staff member, who signs in', async () => {
  await admin.goto('/field-agents');
  await admin.getByRole('button', { name: 'Add field agent' }).click();
  await admin.getByLabel('Full name').fill('Mary Agent');
  await admin.getByLabel('WhatsApp number').fill(PHONE);
  await admin.getByLabel('Store or container name').fill('Test Store');
  await admin.getByRole('button', { name: 'Add agent', exact: true }).click();
  await expect(admin.getByRole('cell', { name: /Mary Agent/ })).toBeVisible();

  await admin.goto('/staff');
  await admin.getByRole('button', { name: /^Add staff/ }).click();
  await admin.getByLabel('Full name').fill(STAFF.name);
  await admin.getByLabel('Email').fill(STAFF.email);
  await admin.locator('form').getByRole('button', { name: /^(Add|Create)/ }).click();
  const temporary = admin.locator('dt', { hasText: 'Temporary password' }).locator('xpath=following-sibling::dd[1]');
  const password = (await temporary.innerText()).trim().split(/\s/)[0];
  await firstSignIn(staff, STAFF.email, password);

  await expect(staff.getByRole('link', { name: 'Staff & access' })).toHaveCount(0);
  await staff.goto('/staff');
  await expect(staff.getByRole('button', { name: /^Add staff/ })).toHaveCount(0);
});

test('a PIN reset from WhatsApp reaches staff, who reply', async () => {
  await staff.goto('/tickets');
  await expect(staff.getByText('Inbox zero')).toBeVisible();
  inbound('Hi', 'PIN reset', 'Customer 0971234567');
  const chat = staff.getByRole('region', { name: 'Conversation with Mary Agent' });
  await expect(chat.getByText('Customer 0971234567')).toBeVisible();
  await staff.getByLabel('Reply message').fill('Checking now');
  await staff.getByLabel('Send reply').click();
  await expect(chat.getByText('Checking now')).toBeVisible();
  await expect(staff.getByLabel('Reply message')).toHaveValue('');
});

test('two people editing one case never overwrite each other unseen', async () => {
  await admin.goto('/tickets/all');
  const theirs = admin.getByLabel('NRC number');
  const mine = staff.getByLabel('NRC number');
  await expect(theirs).toBeVisible();

  // Different fields at once: both are kept.
  await mine.fill('111111/11/1');
  await admin.getByLabel('Region / province').fill('Lusaka');
  await Promise.all([mine.blur(), admin.getByLabel('Region / province').blur()]);
  await expect(theirs).toHaveValue('111111/11/1');
  await expect(staff.getByLabel('Region / province')).toHaveValue('Lusaka');

  // The same field: whoever saves second is told, and keeps what they typed.
  await mine.fill('222222/22/2');
  await theirs.fill('333333/33/3');
  await theirs.blur();
  await expect(staff.getByLabel('Region / province')).toHaveValue('Lusaka');
  await mine.blur();
  await expect(staff.getByText('NRC number was just changed to "333333/33/3"').first()).toBeVisible();
  await expect(mine).toHaveValue('222222/22/2');
  // Having seen it, they can decide to change it.
  await expect(async () => {
    await mine.focus();
    await mine.blur();
    await expect(theirs).toHaveValue('222222/22/2', { timeout: 7_000 });
  }).toPass();
});

test('a status changed by someone else is not changed again unseen', async () => {
  // Hold back the staff member's refreshes, so they act on what they last saw.
  await staff.route(/\/api\/tickets(\/[^/]+)?$/, (route) => (route.request().method() === 'GET' ? route.abort() : route.continue()));
  await admin.getByText('Change status manually').click();
  await admin.getByRole('button', { name: 'Pending info', exact: true }).click();
  await expect(admin.getByRole('button', { name: 'Pending info', exact: true })).toHaveCount(0);
  await staff.getByText('Change status manually').click();
  await staff.getByRole('button', { name: 'Escalated', exact: true }).click();
  await expect(staff.getByText(/changed to "Pending information" while you were working/).first()).toBeVisible();
  await staff.unrouteAll({ behavior: 'ignoreErrors' });
  await staff.reload();
});

test('a resolved case leaves the open list and is found among closed ones', async () => {
  await staff.getByRole('button', { name: 'Reset successful' }).click();
  await expect(staff.getByLabel('Reply message')).toHaveValue(/processed successfully/);
  await staff.getByLabel('Send reply').click();
  await expect(staff.getByRole('button', { name: 'Reopen case' })).toBeVisible();
  const list = staff.getByRole('region', { name: 'Tickets' });
  await expect(list.getByText('Mary Agent')).toHaveCount(0);

  await staff.getByRole('tab', { name: /^Closed/ }).click();
  await expect(list.getByText('Mary Agent')).toBeVisible();
  await staff.getByLabel('Search tickets').fill('nothing like this');
  await expect(list.getByText('Nothing matches')).toBeVisible();
  await staff.getByLabel('Search tickets').fill('971234567');
  await expect(list.getByText('Mary Agent')).toBeVisible();

  await staff.getByRole('button', { name: 'Reopen case' }).click();
  await expect(staff.getByLabel('Reply message')).toBeVisible();
});

test('every screen loads for the administrator', async () => {
  for (const [path, heading] of [
    ['/dashboard', /Test/],
    ['/tickets/escalated', /Escalated/],
    ['/reports', /Report/],
    ['/operations', /Operations/],
    ['/responses', /Responses/i],
    ['/field-agents', /Field agents/],
    ['/settings', /Settings/],
  ]) {
    await admin.goto(path);
    await expect(admin.getByRole('heading', { level: 1 })).toContainText(heading);
    await expect(admin.getByText('Request failed')).toHaveCount(0);
  }
  expect(problems).toEqual([]);
});

test('reports can be limited to a range of days', async () => {
  await admin.goto('/reports');
  const created = admin.getByText('Tickets created').locator('../..');
  await expect(created).toContainText(/[1-9]/);
  await expect(admin.getByText(/of [0-9]+ within 5 min/)).toBeVisible();
  await admin.getByRole('button', { name: 'Today' }).click();
  await expect(created).toContainText(/[1-9]/);
  await admin.screenshot({ path: join(here, '.output', 'reports.png'), fullPage: true });
  await admin.getByLabel('From', { exact: true }).fill('2020-01-01');
  await admin.getByLabel('To', { exact: true }).fill('2020-01-02');
  await expect(created).toContainText('0 still open');
  await expect(admin.getByText('No PIN resets to measure')).toBeVisible();
  await admin.getByLabel('From', { exact: true }).fill('2020-01-03');
  await expect(admin.getByText('The first date is after the last.')).toBeVisible();
});

test('an administrator sets how many tickets someone may hold', async () => {
  await admin.goto('/staff');
  const limit = admin.getByLabel(`Most open tickets for ${STAFF.name}`);
  await limit.fill('3');
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(admin.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
  await admin.reload();
  await expect(limit).toHaveValue('3');
  await admin.screenshot({ path: join(here, '.output', 'staff.png'), fullPage: true });
});

test('an administrator resets a lost authenticator', async ({ browser }) => {
  await admin.goto('/staff');
  admin.on('dialog', (dialog) => void dialog.accept());
  await admin.getByRole('button', { name: /authenticator/i }).last().click();
  const temporary = admin.locator('dt', { hasText: 'Temporary password' }).locator('xpath=following-sibling::dd[1]');
  const password = (await temporary.innerText()).trim().split(/\s/)[0];
  // Their old session is over, and they set up both again from the start.
  const again = await open(browser);
  PASSWORD = `E2e-${randomUUID()}`;
  await firstSignIn(again, STAFF.email, password);
});
