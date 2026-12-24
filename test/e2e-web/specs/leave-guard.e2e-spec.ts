import { REALTIME_EVENTS } from '@synapsedesk/contracts';
import {
  expect,
  test,
  type Page,
  type WebSocketRoute,
} from '../utils/coverage';
import { signInAs, tenant } from '../utils/screens/tenant';
import { clearThrottles } from '../utils/support';

/**
 * Leaving a page with something to lose, on a phone: what the pressed link was
 * in (the menu, a toast) neither stays open over the next page nor covers the
 * question.
 */
test.use({
  viewport: { width: 390, height: 844 },
  // The full build: the headless shell has no media capture at all.
  channel: 'chromium',
  launchOptions: { args: ['--use-fake-device-for-media-stream'] },
  permissions: ['microphone'],
});

test.beforeEach(clearThrottles);

const menu = (page: Page) => page.getByRole('dialog', { name: 'Sidebar' });
const stop = (page: Page) =>
  page.getByRole('button', { name: 'Stop recording' });

async function recording(page: Page) {
  const { priya } = await tenant('dictation-ask');
  await signInAs(page, priya);
  await page.goto('/ask');
  await page.getByRole('button', { name: 'Dictate' }).click();
  await expect(stop(page)).toBeFocused();
}

/** Presses `name` in the phone's menu, and has the page ask. */
async function pressInMenu(page: Page, name: string) {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await menu(page).getByRole('link', { name }).click();
}

test('**“Discard recording” goes where the menu’s link does, and closes the menu**', async ({
  page,
}) => {
  await recording(page);
  await pressInMenu(page, 'My requests');
  await page.getByRole('button', { name: 'Discard recording' }).click();

  await expect(page).toHaveURL(/\/requests$/);
  await expect(menu(page)).toBeHidden();
});

test('**“Discard changes” on the profile closes the menu too**', async ({
  page,
}) => {
  const { priya } = await tenant('dictation-ask');
  await signInAs(page, priya);
  await page.goto('/profile');
  await page.getByLabel('Full name').fill('Priya S.');
  await pressInMenu(page, 'My requests');
  await page.getByRole('button', { name: 'Discard changes' }).click();

  await expect(page).toHaveURL(/\/requests$/);
  await expect(menu(page)).toBeHidden();
});

test.describe('a lasting toast’s Open', () => {
  const TITLE = 'Your request #1052 was escalated';
  /** The page's own socket, and one HIGH notification through it. */
  async function notified(page: Page) {
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/socket\.io\//, (ws) => {
      const server = ws.connectToServer();
      socket = ws;
      server.onMessage((frame) => ws.send(frame));
      ws.onMessage((frame) => server.send(frame));
    });
    const read: string[] = [];
    await page.route('**/api/v1/notifications/*/read', async (route) => {
      read.push(route.request().url());
      await route.fulfill({
        json: {
          success: true,
          statusCode: 200,
          message: 'OK',
          data: { unreadCount: 0, countedAt: new Date().toISOString() },
        },
      });
    });
    await recording(page);
    await expect.poll(() => socket !== undefined).toBe(true);
    await page.waitForTimeout(500);
    const data = {
      notificationId: '5b8f0f0e-3c1a-4a59-9d51-0d6f3a1c2b10',
      type: 'ticket.escalated',
      priority: 'HIGH',
      title: TITLE,
      organizationId: 'o1',
      recipientId: 'priya',
      body: 'Your request',
      groupKey: null,
      groupCount: 1,
      data: { ticketNumber: 1052 },
      actionUrl: '/tickets/1052',
      occurredAt: new Date().toISOString(),
    };
    socket!.send(
      // The payload itself, with no envelope, as notification-service sends it.
      `42/ws,${JSON.stringify([REALTIME_EVENTS.notificationNew, data])}`,
    );
    const toast = page.locator('[data-sonner-toast]', { hasText: TITLE });
    await toast.getByRole('link', { name: 'Open' }).click();
    return { toast, read };
  }

  test('**makes way for the question**; staying goes back to the recording, unread', async ({
    page,
  }) => {
    const { toast, read } = await notified(page);
    await expect(toast).toBeHidden();
    await page.getByRole('button', { name: 'Stay on this page' }).click();
    await expect(stop(page)).toBeFocused();

    await expect(page).toHaveURL(/\/ask$/);
    expect(read).toEqual([]);
  });

  test('**leaving opens it, and marks it read**', async ({ page }) => {
    const { toast, read } = await notified(page);
    await expect(toast).toBeHidden();
    await page.getByRole('button', { name: 'Discard recording' }).click();

    await expect(page).toHaveURL(/\/tickets\/1052/);
    await expect.poll(() => read.length).toBe(1);
  });
});
