import type { Page, Route } from '@playwright/test';
import { expect, test } from '../utils/coverage';
import {
  clearThrottles,
  DEMO_PASSWORD,
  seededActors,
  signIn,
} from '../utils/support';

test.beforeEach(clearThrottles);

/**
 * Two tabs of one browser whose access cookie expired together, each
 * refreshing with the same refresh cookie: the first rotates it, and the
 * second, inside the re-answer window, gets the same successor. Neither is
 * signed out.
 */
test('two tabs refreshing with the same cookie at once both stay signed in', async ({
  browser,
}) => {
  const { requester } = await seededActors();
  const context = await browser.newContext();
  const first = await context.newPage();
  await signIn(first, requester.email, DEMO_PASSWORD);
  await expect(first).toHaveURL(/\/(tickets|ask)$/);

  // The signed-in document refreshes on its own; parked, so each tab below
  // sends exactly one refresh.
  await first.goto('about:blank');

  // Both tabs' access cookie expired; the refresh cookie is still good.
  await context.clearCookies({ name: 'access_token' });
  // The first two refreshes are held until both are sent, then go at once, so
  // both carry the cookie the jar held before either was answered.
  const held: Route[] = [];
  await context.route('**/api/v1/auth/refresh', async (route) => {
    if (held.length >= 2) return route.continue();
    held.push(route);
    if (held.length === 2) await Promise.all(held.map((r) => r.continue()));
  });
  const second = await context.newPage();

  const refreshOf = (page: Page) =>
    page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/auth/refresh'),
    );
  const answers = Promise.all([refreshOf(first), refreshOf(second)]);
  await Promise.all([first.goto('/tickets'), second.goto('/tickets')]);
  const [one, other] = await answers;

  const cookies = await Promise.all(
    held.map(async (route) => {
      const header = await route.request().headerValue('cookie');
      return /(?:^|;\s*)refresh_token=([^;]+)/.exec(header ?? '')?.[1];
    }),
  );
  expect(
    cookies[0],
    'the first refresh carries the refresh cookie',
  ).toBeTruthy();
  expect(cookies[1], 'both refreshes carry the same refresh cookie').toBe(
    cookies[0],
  );
  // The second is answered with the first's successor, not a replay's 401.
  expect([one.status(), other.status()]).toEqual([200, 200]);
  for (const page of [first, second]) {
    await expect(page).toHaveURL(/\/tickets$/);
  }
  await context.close();
});
