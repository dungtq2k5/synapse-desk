import {
  expect,
  request as newRequest,
  test,
  type Page,
} from '../utils/coverage';
import { invitationLink, markVerified } from '../utils/emailed';
import { WEB_URL } from '../utils/ingress';
import { expectFocusVisible, pressOn, typeInto } from '../utils/keyboard';
import {
  api,
  clearThrottles,
  DEMO_PASSWORD,
  seededActors,
  signIn,
  totp,
} from '../utils/support';

test.beforeEach(clearThrottles);

test('a password sign-in lands on the ticket list', async ({ page }) => {
  const { admin } = await seededActors();

  await signIn(page, admin.email, DEMO_PASSWORD);

  await expect(page).toHaveURL(/\/tickets$/);
  await expect(page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^#\d+/ }).first()).toBeVisible();
});

test('a wrong password says so, without saying which field', async ({
  page,
}) => {
  const { admin } = await seededActors();

  await signIn(page, admin.email, 'not-the-password');

  await expect(page.getByText('Email or password is incorrect')).toBeVisible();
  await expect(page.getByText('Check both and try again.')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

/**
 * A new person founding a new organization, on a domain no other organization
 * allows: registration makes them its admin. Each run's domains are its own,
 * because the databases outlive a run and a domain an organization already
 * allows would make the registration join it instead.
 */
async function founder(email: string) {
  const session = await newRequest.newContext({ baseURL: WEB_URL });
  await api(session, 'POST', '/auth/register', {
    email,
    password: DEMO_PASSWORD,
    fullName: 'Robin Vale',
  });
  await api(session, 'POST', '/auth/login', { email, password: DEMO_PASSWORD });
  return session;
}

/**
 * A new founder's sign-in stops at their email code first (registration sent
 * one); these journeys are about what comes before, so they leave it for later.
 */
async function verifyLater(page: Page) {
  await expect(
    page.getByRole('heading', { name: 'Verify your email' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Verify later' }).click();
}

const run = Date.now();
const domain = (name: string) => `${name}-${run}.example.test`;

test('one email in two organizations: choose one', async ({ page }) => {
  // Robin founds the first organization; the second invites Robin, and Robin
  // accepts with the same password, so a sign-in matches both.
  const email = `robin@${domain('first')}`;
  const first = await founder(email);
  await first.dispose();
  const secondEmail = `sam@${domain('second')}`;
  // Inviting needs a verified address, read from the session: a new one.
  await (await founder(secondEmail)).dispose();
  await markVerified(secondEmail);
  const second = await newRequest.newContext({ baseURL: WEB_URL });
  await api(second, 'POST', '/auth/login', {
    email: secondEmail,
    password: DEMO_PASSWORD,
  });
  await api(second, 'POST', '/users/invitations', {
    invitations: [{ email }],
  });
  await second.dispose();
  const link = await invitationLink(email);
  const joining = await newRequest.newContext({ baseURL: WEB_URL });
  await api(joining, 'POST', '/users/invitations/accept', {
    token: new URL(link, WEB_URL).searchParams.get('token'),
    password: DEMO_PASSWORD,
    fullName: 'Robin Vale',
  });
  await joining.dispose();

  await signIn(page, email, DEMO_PASSWORD);

  await expect(
    page.getByRole('heading', { name: 'Choose an organization' }),
  ).toBeVisible();
  await expect(
    page.getByText(`${email} belongs to more than one`),
  ).toBeVisible();
  await page
    .getByRole('button', { name: new RegExp(`Workspace for ${secondEmail}`) })
    .click();

  // The accepted invitation proved Robin's address there: no email code.
  await expect(page).toHaveURL(/\/ask$/);
});

test('an organization that requires two-step: setting it up signs you in', async ({
  page,
}) => {
  const email = `robin@${domain('two-step')}`;
  const session = await founder(email);
  await api(session, 'PATCH', '/organizations/current/settings', {
    enforceTwoFactor: true,
  });
  await session.dispose();

  await signIn(page, email, DEMO_PASSWORD);

  await expect(
    page.getByRole('heading', { name: 'Set up two-step verification' }),
  ).toBeVisible();
  // The key renders after the heading: wait for it, then read it.
  await expect(page.locator('code')).toHaveText(/^[A-Z2-7 ]+$/);
  const key = (await page.locator('code').innerText()).trim();
  await page.getByLabel('Enter the 6-digit code from the app').fill(totp(key));
  await page.getByRole('button', { name: 'Verify and continue' }).click();

  await expect(
    page.getByRole('heading', { name: 'Save your backup codes' }),
  ).toBeVisible();
  const continueButton = page.getByRole('button', { name: 'Continue' });
  await expect(continueButton).toHaveAttribute('aria-disabled', 'true');
  await page.getByLabel('I’ve saved my backup codes somewhere safe').check();
  await continueButton.click();

  // The code that enabled two-step also signed in: no second two-step code
  // is asked, only the new founder's email code.
  await verifyLater(page);
  await expect(page).toHaveURL(/\/tickets$/);
  await expect(page.getByLabel('Verification code')).toHaveCount(0);
});

test('by keyboard alone: a password, then the two-step code, then the app', async ({
  page,
}) => {
  const email = `robin@${domain('keyboard')}`;
  const session = await founder(email);
  const { otpauthUri } = await api<{ otpauthUri: string }>(
    session,
    'POST',
    '/auth/2fa/setup',
  );
  const secret = new URL(otpauthUri).searchParams.get('secret')!;
  const enabledWith = totp(secret);
  await api(session, 'POST', '/auth/2fa/enable', { code: enabledWith });
  await session.dispose();

  await page.goto('/login');
  await typeInto(page, page.getByLabel('Email'), email);
  await typeInto(
    page,
    page.getByLabel('Password', { exact: true }),
    DEMO_PASSWORD,
  );
  await pressOn(page, page.getByRole('button', { name: 'Sign in' }));

  // The code field takes focus, and shows it.
  const code = page.getByLabel('Verification code');
  await expect(code).toBeFocused();
  await expectFocusVisible(page);
  // A code is good once: wait for the next one after the code that enabled it.
  await expect
    .poll(() => totp(secret), { timeout: 35_000, intervals: [1_000] })
    .not.toBe(enabledWith);
  await page.keyboard.type(totp(secret));

  await expect(
    page.getByRole('heading', { name: 'Verify your email' }),
  ).toBeVisible();
  await pressOn(page, page.getByRole('button', { name: 'Verify later' }));
  await expect(page).toHaveURL(/\/tickets$/);
  // The first stop on a page is the skip link, and it goes to the content.
  await page.reload();
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('link', { name: 'Skip to content' }),
  ).toBeFocused();
  await expectFocusVisible(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
});
