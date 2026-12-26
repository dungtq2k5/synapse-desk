import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  expect,
  test,
  type Locator,
  type Page,
  type WebSocketRoute,
} from '../../utils/coverage';
import { CLIENT_EVENTS, REALTIME_EVENTS } from '@synapsedesk/contracts';
import { api } from '../../utils/support';
import { REPO_ROOT } from '../../../system/utils/services';
import { look, tabsThrough } from '../../utils/screens/look';
import {
  sessionAs,
  signInAs,
  tenant,
  type Person,
} from '../../utils/screens/tenant';
import {
  uploadToPresigned,
  type SignedUpload,
} from '@synapsedesk/testing/upload';

/**
 * The ticket page, in every state, light and dark, at both widths. The thread
 * renders on the server, so it is the tenant's own (tenant.ts: every kind of
 * entry and every stored AI answer status). Live states come from the people
 * themselves, in a second browser or through the API, or from frames played
 * into this page's socket where the server can't be asked for them (an
 * answer mid-stream, one that failed, one that was stopped).
 */

async function open(page: Page, person: Person, ticketId: string) {
  await signInAs(page, person);
  await page.goto(`/tickets/${ticketId}`);
  await expect(page.getByRole('log', { name: 'Conversation' })).toBeVisible();
}

test.describe('the thread', () => {
  test('as the assignee: every entry, the composer', async ({ page }) => {
    const { maya, tickets } = await tenant('thread');
    await open(page, maya, tickets.desk);
    await expect(
      page.getByText('Finance confirmed desks are in scope this year.'),
    ).toBeVisible();
    await expect(page.getByText('This message was removed.')).toBeVisible();
    await look(page, 'ticket-agent');
  });

  test('as the assignee: the composer’s focus order', async ({ page }) => {
    const { maya, tickets } = await tenant('thread');
    await open(page, maya, tickets.desk);
    await expect(
      page.getByText('Finance confirmed desks are in scope this year.'),
    ).toBeVisible();
    await expect(page.getByText('This message was removed.')).toBeVisible();

    await page.getByRole('radio', { name: 'Reply' }).focus();
    await tabsThrough(page, [
      /^Preview$/,
      /^Draft with AI$/,
      /^Reply to Priya$/,
    ]);
    await page.keyboard.type('On it.');
    await tabsThrough(page, [/^Attach files$/, /^Dictate$/, /^Send reply$/]);
  });

  test('as the assignee, writing an internal note', async ({ page }) => {
    const { maya, tickets } = await tenant('thread');
    await open(page, maya, tickets.desk);
    await page.getByRole('radio', { name: 'Internal note' }).click();
    await expect(
      page
        .getByRole('form', { name: 'Internal note' })
        .getByText('INTERNAL NOTE · Only agents can see this'),
    ).toBeVisible();
    await look(page, 'ticket-agent-note');
  });

  test('as the person who raised it: no notes, one composer, ask a person', async ({
    page,
  }) => {
    const { priya, tickets } = await tenant('thread');
    await open(page, priya, tickets.desk);
    await expect(
      page.getByText('Finance confirmed desks are in scope this year.'),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Ask a person' }),
    ).toBeVisible();
    await look(page, 'ticket-requester');
  });

  test('a question asked with files: one in the thread, one that didn’t attach', async ({
    page,
  }) => {
    const { priya } = await tenant('thread-opening');
    const ticketId = await askWithFile(priya, 'error-screen.png');
    // What Ask leaves when a file didn't attach, for the page it opens.
    await page.addInitScript(
      (left) => sessionStorage.setItem('synapsedesk.opening-skipped', left),
      JSON.stringify({ ticketId, names: ['invoice.heic'] }),
    );
    await open(page, priya, ticketId);
    await expect(
      page.getByRole('button', { name: /^error-screen\.png/ }),
    ).toBeVisible();
    await expect(
      page.getByText(
        'We couldn’t attach invoice.heic, so the answer doesn’t use it. You can attach it again below.',
      ),
    ).toBeVisible();
    await expect(
      page.getByText(
        'Not what you needed? A person from the support team can take over.',
      ),
    ).toBeVisible({ timeout: 30_000 });
    await look(page, 'ticket-opening-files');
  });

  test('a file name with no spaces wraps inside its bubble', async ({
    page,
  }) => {
    const { priya } = await tenant('thread-long-name');
    const fileName =
      'Screenshot_20261218_214523_portal_allowance_balance_showing_the_wrong_reset_date_after_the_update.png';
    const ticketId = await askWithFile(priya, fileName);
    await open(page, priya, ticketId);
    const chip = page.getByRole('button', { name: new RegExp(`^${fileName}`) });
    await expect(chip).toBeVisible();
    await expect(
      page.getByText(
        'Not what you needed? A person from the support team can take over.',
      ),
    ).toBeVisible({ timeout: 30_000 });
    // At a phone's width the chip stays inside its bubble, wrapping the name.
    const initial = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: initial.height });
    const bubble = chip.locator('xpath=ancestor::article[1]');
    const [inner, outer] = await Promise.all([
      chip.boundingBox(),
      bubble.boundingBox(),
    ]);
    expect(inner!.x + inner!.width).toBeLessThanOrEqual(
      outer!.x + outer!.width,
    );
    await page.setViewportSize(initial);
    await look(page, 'ticket-long-file-name');
  });

  test('as another agent: only the assignee can reply', async ({ page }) => {
    const { jordan, tickets } = await tenant('thread');
    await open(page, jordan, tickets.desk);
    await expect(
      page.getByText('Only the assignee can reply or add notes.'),
    ).toBeVisible();
    await look(page, 'ticket-other-agent');
  });

  test('a closed ticket says so instead of a composer', async ({ page }) => {
    const { maya, tickets } = await tenant('thread');
    await open(page, maya, tickets.printer);
    await expect(page.getByText('This ticket is closed.')).toBeVisible();
    await look(page, 'ticket-closed');
  });

  test("not found: we can't find that ticket", async ({ page }) => {
    const { maya } = await tenant('thread');
    await signInAs(page, maya);
    await page.goto(`/tickets/${randomUUID()}`);
    await expect(
      page.getByRole('heading', { name: 'We can’t find that ticket' }),
    ).toBeVisible();
    await look(page, 'ticket-not-found');
  });

  test('a reply that was not sent, with Retry', async ({ page }) => {
    const { maya, tickets } = await tenant('thread');
    await open(page, maya, tickets.desk);
    await page.route('**/api/v1/tickets/*/messages', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 500,
            json: {
              success: false,
              statusCode: 500,
              error: 'Internal server error!',
            },
          })
        : route.fallback(),
    );
    await page.getByRole('textbox', { name: 'Reply to Priya' }).fill('On it.');
    await page.getByRole('button', { name: 'Send reply' }).click();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await look(page, 'ticket-send-failed');
  });
});

test.describe('an answer from the AI, live', () => {
  /**
   * This page's socket, with frames played into it: the gateway's own
   * `{ success, message, data }` frames on the `/ws` namespace. A cancel the
   * page sends is answered here, never reaching the server.
   */
  async function tap(page: Page) {
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/socket\.io\//, (ws) => {
      const server = ws.connectToServer();
      socket = ws;
      ws.onMessage((frame) => {
        const cancel = new RegExp(
          `^42/ws,(\\d+)\\["${CLIENT_EVENTS.aiStreamCancel}"`,
        ).exec(String(frame));
        if (cancel) {
          ws.send(
            `43/ws,${cancel[1]}${JSON.stringify([
              {
                success: true,
                message: 'Canceled',
                data: { canceled: true },
              },
            ])}`,
          );
        } else {
          server.send(frame);
        }
      });
      server.onMessage((frame) => ws.send(frame));
    });
    const drop = async () => {
      // No way back: the page stays without a connection.
      await page.routeWebSocket(/\/socket\.io\//, (ws) => void ws.close());
      await socket!.close();
    };
    const play = async (event: string, data: unknown) => {
      // The page connects after it hydrates; play once it has.
      await expect.poll(() => socket !== undefined).toBe(true);
      await page.waitForTimeout(500);
      socket!.send(
        `42/ws,${JSON.stringify([event, { success: true, message: 'OK', data }])}`,
      );
    };
    return { play, drop };
  }

  test('cut off by a dropped connection: still on its way', async ({
    page,
  }) => {
    const { priya, tickets } = await tenant('thread');
    const { play, drop } = await tap(page);
    await open(page, priya, tickets.desk);
    await play(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 'stream-4',
      ticketId: tickets.desk,
      token: 'Yes. The home-office allowance covers',
    });
    await expect(page.getByText('Writing an answer…')).toBeVisible();
    await drop();
    await expect(
      page.getByText('The full answer will show here when it’s ready.'),
    ).toBeVisible();
    // The shell says so too, a moment later, and stays in view at the thread's
    // end, where its header isn't.
    const paused = page.getByRole('region', { name: 'Live updates' });
    await expect(paused).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(page.getByRole('banner')).not.toBeInViewport();
    await expect(paused).toBeInViewport({ ratio: 1 });
    // Going back up by keyboard, no control is focused under it.
    const size = page.viewportSize()!;
    for (const width of [size.width, 390]) {
      await page.setViewportSize({ ...size, width });
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.getByPlaceholder('Write a message…').focus();
      expect(await coveredGoingUp(page, paused), `at ${width}`).toEqual([]);
    }
    await page.setViewportSize(size);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement).blur();
      window.scrollTo(0, 0);
    });
    await look(page, 'ticket-ai-interrupted');
  });

  test('streaming, then stopped by the person who asked', async ({ page }) => {
    const { priya, tickets } = await tenant('thread');
    const { play } = await tap(page);
    await open(page, priya, tickets.desk);
    await play(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 'stream-1',
      ticketId: tickets.desk,
      token: 'Yes. The home-office allowance covers',
    });
    await expect(page.getByText('Writing an answer…')).toBeVisible();
    await look(page, 'ticket-ai-streaming');

    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(
      page.getByText('Answer stopped.', { exact: false }),
    ).toBeVisible();
    await look(page, 'ticket-ai-stopped');
  });

  test('at the AI limit: the assistant isn’t available', async ({ page }) => {
    const { priya, tickets } = await tenant('thread');
    const { play } = await tap(page);
    await open(page, priya, tickets.desk);
    await play(REALTIME_EVENTS.aiStreamDone, {
      streamId: 'stream-3',
      ticketId: tickets.desk,
      messageId: null,
      status: 'AT_CAP',
    });
    await expect(
      page.getByText('The assistant isn’t available right now.'),
    ).toBeVisible();
    await look(page, 'ticket-ai-at-cap');
  });

  test('broken off before it finished', async ({ page }) => {
    const { priya, tickets } = await tenant('thread');
    const { play } = await tap(page);
    await open(page, priya, tickets.desk);
    await play(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 'stream-2',
      ticketId: tickets.desk,
      token: 'Yes. The home-office',
    });
    await play(REALTIME_EVENTS.aiStreamError, {
      streamId: 'stream-2',
      ticketId: tickets.desk,
    });
    await expect(
      page.getByText('The answer stopped before it finished.', {
        exact: false,
      }),
    ).toBeVisible();
    await look(page, 'ticket-ai-failed');
  });
});

/** The thread's controls Shift+Tab focuses behind `banner`, up to the banner. */
async function coveredGoingUp(page: Page, banner: Locator): Promise<string[]> {
  const covered: string[] = [];
  let seen = 0;
  for (; seen < 60; seen += 1) {
    await page.keyboard.press('Shift+Tab');
    const top = (await banner.boundingBox())!;
    const focused = await page.evaluate(() => {
      const element = document.activeElement!;
      const { y, height } = element.getBoundingClientRect();
      return {
        y,
        height,
        inThread: element.closest('[role=log]') !== null,
        name: element.getAttribute('aria-label') ?? element.textContent,
      };
    });
    if (!focused.inThread) {
      if (seen > 5) break;
      continue;
    }
    if (focused.y < top.y + top.height) covered.push(focused.name ?? '');
  }
  expect(seen, 'controls passed').toBeGreaterThan(5);
  return covered;
}

/** Settles when the page's socket is told it joined a ticket's room. */
function joined(page: Page): Promise<void> {
  return new Promise((resolve) => {
    page.on('websocket', (socket) =>
      socket.on('framereceived', ({ payload }) => {
        if (String(payload).includes(`"${REALTIME_EVENTS.ticketJoined}"`)) {
          resolve();
        }
      }),
    );
  });
}

test.describe('the thread, live', () => {
  test('who else is viewing, and who is typing', async ({ page, browser }) => {
    const { maya, jordan, priya, tickets } = await tenant('presence');
    await open(page, maya, tickets.desk);

    const others = await Promise.all(
      [jordan, priya].map(async (person) => {
        const context = await browser.newContext();
        const other = await context.newPage();
        const inRoom = joined(other);
        await open(other, person, tickets.desk);
        // A keystroke before the socket is in the room isn't sent, and the
        // next one within 2 s isn't either.
        await inRoom;
        return { context, page: other };
      }),
    );
    await expect(page.getByText('Jordan Lee is also viewing')).toBeVisible();
    // Typing repeats while the hint lasts; the first one is enough to draw.
    await others[1].page
      .getByRole('textbox')
      .pressSequentially('Thanks', { delay: 50 });
    await expect(page.getByText('Priya Shah is typing…')).toBeVisible();
    // Priya keeps typing while the captures run: typing ends 3 s after the
    // last keystroke, and four captures take longer than that on a runner.
    const keepTyping = setInterval(() => {
      void others[1].page.keyboard.type('.').catch(() => undefined);
    }, 1_000);
    try {
      await look(page, 'ticket-presence');
    } finally {
      clearInterval(keepTyping);
    }
    for (const other of others) await other.context.close();
  });

  test('a new message while reading further up: the pill', async ({ page }) => {
    const { maya, priya, tickets } = await tenant('pill');
    await open(page, maya, tickets.desk);
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const priyas = await sessionAs(priya);
    await api(priyas, 'POST', `/tickets/${tickets.desk}/messages`, {
      content: 'Here’s the size I need, too.',
      isInternalNote: false,
      invokeAi: false,
    });
    await priyas.dispose();
    await expect(
      page.getByRole('button', { name: /1 new message/ }),
    ).toBeVisible();
    await look(page, 'ticket-new-message-pill');
  });

  // A status change, not a priority one: ticket-service publishes no event
  // when only the priority changes, so that doesn't land in place.
  test('a status change lands in place', async ({ page }) => {
    const { maya, tickets } = await tenant('changes');
    await open(page, maya, tickets.desk);
    const mayas = await sessionAs(maya);
    await api(mayas, 'POST', `/tickets/${tickets.desk}/status`, {
      status: 'PENDING_AGENT',
      reason: 'Waiting on Finance',
    });
    await mayas.dispose();
    await expect(
      page.getByRole('main').getByText('Pending agent').first(),
    ).toBeVisible();
    await look(page, 'ticket-changed-in-place');
  });
});

test.describe('ask a person', () => {
  test('asking: busy until the support team answers', async ({ page }) => {
    const { priya, tickets } = await tenant('ask-busy');
    await open(page, priya, tickets.desk);
    await page.route('**/api/v1/tickets/*/escalate', () => undefined);
    await page.getByRole('button', { name: 'Ask a person' }).click();
    await expect(page.getByRole('button', { name: 'Asking…' })).toBeDisabled();
    await look(page, 'ticket-ask-busy');
  });

  test('asking failed: a toast with Try again', async ({ page }) => {
    const { priya, tickets } = await tenant('ask-failed');
    await open(page, priya, tickets.desk);
    await page.route('**/api/v1/tickets/*/escalate', (route) =>
      route.fulfill({
        status: 500,
        json: {
          success: false,
          statusCode: 500,
          error: 'Internal server error!',
        },
      }),
    );
    await page.getByRole('button', { name: 'Ask a person' }).click();
    await expect(
      page.getByText('Couldn’t reach the support team', { exact: true }),
    ).toBeVisible();
    await look(page, 'ticket-ask-failed', { viewportOnly: true });
  });

  test('asked: the escalation notice takes focus', async ({ page }) => {
    const { priya, tickets } = await tenant('ask');
    await open(page, priya, tickets.desk);
    await page.getByRole('button', { name: 'Ask a person' }).click();
    await expect(page.locator(':focus')).toContainText(
      'Escalated to the support team.',
    );
    await expect(
      page.getByRole('button', { name: 'Ask a person' }),
    ).toHaveCount(0);
    await look(page, 'ticket-asked');
  });
});

/**
 * Asks a question as `person` with one small PNG attached under `fileName`
 * (storage checks the bytes against the type, so it stays a PNG), and returns
 * the conversation's ticket id.
 */
async function askWithFile(person: Person, fileName: string): Promise<string> {
  const session = await sessionAs(person);
  try {
    const bytes = readFileSync(
      join(REPO_ROOT, 'test/fixtures/images/avatar.png'),
    );
    const signed = await api<SignedUpload & { objectPath: string }>(
      session,
      'POST',
      '/tickets/attachments/upload-url',
      { fileName, fileSizeBytes: bytes.length, mimeType: 'image/png' },
    );
    const sent = await uploadToPresigned(signed, new Uint8Array(bytes));
    expect(sent.ok).toBe(true);
    const { id } = await api<{ id: string }>(
      session,
      'POST',
      '/chat/conversations',
      {
        title: 'Does the allowance reset in January?',
        message:
          'Does the allowance reset in January or on my start date? The portal shows this.',
        attachments: [{ objectPath: signed.objectPath, fileName }],
      },
    );
    return id;
  } finally {
    await session.dispose();
  }
}
