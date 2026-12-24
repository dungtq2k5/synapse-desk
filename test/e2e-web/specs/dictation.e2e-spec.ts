import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { DOUBLE_PRESS_MS } from '@synapsedesk/client-logic';
import { expect, test, type Page, type Route } from '../utils/coverage';
import { REPO_ROOT } from '../../system/utils/services';
import { signInAs, tenant, type Person } from '../utils/screens/tenant';
import { clearThrottles } from '../utils/support';

/**
 * Dictation, end to end: Chromium's fake microphone plays a LibriSpeech clip
 * (fixtures/README.md), the real gateway hands it to speech-service on Whisper
 * `tiny`, and the words land in the box unsent. The refusals are routed, since
 * the real services only refuse on purpose.
 */
const CLIP = join(REPO_ROOT, 'test/e2e-web/fixtures/en15.wav');

test.use({
  // The full build: the headless shell has no media capture at all.
  channel: 'chromium',
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${CLIP}`,
    ],
  },
  permissions: ['microphone'],
});

test.beforeEach(clearThrottles);

const TRANSCRIPTIONS = '**/api/v1/transcriptions';
const NOT_TRANSCRIBED = 'Couldn’t turn your recording into text';

/** Axe finds nothing serious or critical on the page as it stands. */
async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations
      .filter((violation) =>
        ['serious', 'critical'].includes(violation.impact ?? ''),
      )
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`,
      ),
  ).toEqual([]);
}

/** The gateway's answer, or its refusal, as the envelope. */
const answered = (text: string) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({
    success: true,
    statusCode: 200,
    message: 'Recording transcribed',
    data: { text, language: 'en', durationMs: 1200 },
  }),
});
const refused = (status: number, error: string, code?: string) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify({
    success: false,
    statusCode: status,
    error,
    ...(code && { details: { code } }),
  }),
});

/** Every transcription request this page makes answers `reply`. */
async function transcribeWith(
  page: Page,
  reply: (route: Route) => ReturnType<typeof answered> | null,
) {
  const sent: Buffer[] = [];
  await page.route(TRANSCRIPTIONS, async (route) => {
    sent.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
    const answer = reply(route);
    if (answer) await route.fulfill(answer);
  });
  return sent;
}

/** Records for `ms` of real time and stops. */
async function dictate(page: Page, ms = 1500) {
  await page.getByRole('button', { name: 'Dictate' }).click();
  await expect(
    page.getByRole('button', { name: 'Stop recording' }),
  ).toBeFocused();
  await page.waitForTimeout(ms);
  await page.getByRole('button', { name: 'Stop recording' }).click();
}

/** Past the moment in which a press still belongs to a double press. */
const settled = (page: Page) => page.waitForTimeout(DOUBLE_PRESS_MS + 100);

async function openAsk(page: Page, person: Person) {
  await signInAs(page, person);
  await page.goto('/ask');
  return page.getByRole('textbox', { name: 'Your question' });
}

async function openTicket(page: Page, person: Person, ticketId: string) {
  await signInAs(page, person);
  await page.goto(`/tickets/${ticketId}`);
}

const polite = (page: Page) => page.locator('#announcer-polite');

test.describe('Ask', () => {
  test('**records, transcribes through speech-service, and leaves the words unsent**', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const box = await openAsk(page, priya);

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(
      page.getByRole('button', { name: 'Stop recording' }),
    ).toBeVisible();
    await expect(box).toHaveAttribute('readonly', '');
    await expect(
      page.getByRole('button', { name: 'Ask', exact: true }),
    ).toBeHidden();
    await accessible(page);
    await page.waitForTimeout(5000);
    await page.getByRole('button', { name: 'Stop recording' }).click();

    await expect(
      page.locator('#main').getByText('Transcribing…'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Cancel transcribing' }),
    ).toBeFocused();
    await accessible(page);

    await expect(box).toHaveValue(/red|haired|mountain|man/i, {
      timeout: 30_000,
    });
    await expect(box).toBeFocused();
    await expect(box).not.toHaveAttribute('readonly');
    await expect(polite(page)).toHaveText(
      'Text added. Review it before sending.',
    );
    await expect(page).toHaveURL(/\/ask$/);
    await expect(
      page.getByRole('button', { name: 'Ask', exact: true }),
    ).toBeEnabled();
    await accessible(page);
  });

  test('**the words go at the caret**, a space on each side where none was', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => answered('Maya'));
    const box = await openAsk(page, priya);
    await box.fill('Hi there');
    await box.evaluate((element: HTMLTextAreaElement) =>
      element.setSelectionRange(2, 2),
    );

    await dictate(page);

    await expect(box).toHaveValue('Hi Maya there');
    expect(
      await box.evaluate((element: HTMLTextAreaElement) => [
        element.selectionStart,
        element.selectionEnd,
      ]),
    ).toEqual([7, 7]);
    expect(sent[0].toString('latin1')).toMatch(
      /name="surface"\r\n\r\nASK\r\n/u,
    );
  });

  test('**a link to another page asks first**: Stay goes on recording, Discard releases the microphone and goes there', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    // Whether each microphone this page was given still listens.
    await page.addInitScript(() => {
      const { mediaDevices } = navigator;
      const open = mediaDevices.getUserMedia.bind(mediaDevices);
      const given: MediaStreamTrack[] = [];
      mediaDevices.getUserMedia = async (constraints) => {
        const stream = await open(constraints);
        given.push(...stream.getTracks());
        return stream;
      };
      Object.assign(window, {
        listening: () =>
          given.filter(({ readyState }) => readyState === 'live'),
      });
    });
    const listening = () =>
      page.evaluate(
        () =>
          (window as unknown as { listening: () => unknown[] }).listening()
            .length,
      );
    await openAsk(page, priya);
    const dialog = page.getByRole('alertdialog', {
      name: 'Discard your recording?',
    });
    const elsewhere = page.getByRole('link', { name: 'My requests' });
    const stop = page.getByRole('button', { name: 'Stop recording' });
    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(stop).toBeFocused();

    // Within the page: nothing to ask.
    await page.getByRole('link', { name: 'Skip to content' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/ask#main$/);
    await expect(dialog).toBeHidden();

    await elsewhere.click();
    await expect(
      dialog.getByRole('button', { name: 'Stay on this page' }),
    ).toBeFocused();
    await accessible(page);
    // The clock goes on behind it.
    const clock = page.locator('#main').getByText(/^0:\d\d \/ 1:00$/);
    const then = await clock.textContent();
    await expect(clock).not.toHaveText(then!);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(stop).toBeVisible();
    await expect(page).toHaveURL(/\/ask#main$/);
    expect(await listening()).toBe(1);

    await elsewhere.click();
    await dialog.getByRole('button', { name: 'Discard recording' }).click();
    await expect(page).toHaveURL(/\/requests$/);
    // The same document, so what it was given is still known.
    expect(await listening()).toBe(0);
  });

  test('**words that land behind the dialog leave it as it is**, with the focus', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const box = await openAsk(page, priya);
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    await page.route(TRANSCRIPTIONS, async (route) => {
      await landed;
      await route.fulfill(answered('How much carry-over do I get?'));
    });
    await dictate(page);
    await page.getByRole('link', { name: 'My requests' }).click();
    const stay = page.getByRole('button', { name: 'Stay on this page' });
    await expect(stay).toBeFocused();

    land();
    await expect(page.locator('textarea')).toHaveValue(
      'How much carry-over do I get?',
    );
    await expect(stay).toBeFocused();
    await stay.click();
    await expect(box).toHaveValue('How much carry-over do I get?');
    await expect(page).toHaveURL(/\/ask$/);
  });

  test('**Cancel while recording keeps nothing**, sends nothing, and unlocks the box', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => answered('Never'));
    const box = await openAsk(page, priya);

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(
      page.getByRole('button', { name: 'Stop recording' }),
    ).toBeVisible();
    await settled(page);
    await page.getByRole('button', { name: 'Cancel recording' }).click();

    await expect(page.getByRole('button', { name: 'Dictate' })).toBeVisible();
    await expect(box).toBeFocused();
    await expect(box).not.toHaveAttribute('readonly');
    await expect(box).toHaveValue('');
    expect(sent).toHaveLength(0);
  });

  test('**a double click on the mic keeps recording**: its second click, now on Cancel, does nothing', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    await openAsk(page, priya);
    const cancel = page.getByRole('button', { name: 'Cancel recording' });

    await page.getByRole('button', { name: 'Dictate' }).click();
    await cancel.click();
    await settled(page);
    await expect(cancel).toBeVisible();

    await cancel.click();
    await expect(page.getByRole('button', { name: 'Dictate' })).toBeVisible();
  });

  test('**a double click on Stop still transcribes**: its second click, now on Cancel, does nothing', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    await transcribeWith(page, () => answered('Maya'));
    const box = await openAsk(page, priya);
    const stop = page.getByRole('button', { name: 'Stop recording' });

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(stop).toBeFocused();
    await settled(page);
    await stop.dblclick();

    await expect(box).toHaveValue('Maya');
  });

  for (const key of ['Enter', 'Space']) {
    test(`**${key} held on the mic keeps recording**, and pressed again on Stop it stops`, async ({
      page,
    }) => {
      const { priya } = await tenant('dictation-ask');
      const sent = await transcribeWith(page, () => answered('Maya'));
      const box = await openAsk(page, priya);
      const stop = page.getByRole('button', { name: 'Stop recording' });

      await page.getByRole('button', { name: 'Dictate' }).focus();
      // Down again with no up between is the keyboard's own repeat.
      for (let held = 0; held < 20; held += 1) {
        await page.keyboard.down(key);
        await page.waitForTimeout(50);
      }
      await page.keyboard.up(key);
      await expect(stop).toBeFocused();
      await settled(page);
      await expect(stop).toBeVisible();
      expect(sent).toHaveLength(0);

      await page.keyboard.press(key);
      await expect(box).toHaveValue('Maya');
    });
  }

  test('**Cancel while transcribing drops the answer**', async ({ page }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => null);
    const box = await openAsk(page, priya);

    await dictate(page);
    await expect(
      page.locator('#main').getByText('Transcribing…'),
    ).toBeVisible();
    await settled(page);
    await page.getByRole('button', { name: 'Cancel transcribing' }).click();

    await expect(page.getByRole('button', { name: 'Dictate' })).toBeVisible();
    await expect(box).not.toHaveAttribute('readonly');
    await expect(box).toHaveValue('');
    expect(sent).toHaveLength(1);
  });

  test('**stops by itself at 1:00** and transcribes what there is', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => answered('Sixty seconds'));
    await page.clock.install();
    const box = await openAsk(page, priya);

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(page.getByText('0:00 / 1:00')).toBeVisible();
    await page.clock.runFor(59_500);
    await expect(page.getByText('0:59 / 1:00')).toBeVisible();
    expect(sent).toHaveLength(0);
    await page.clock.runFor(600);

    await expect(box).toHaveValue('Sixty seconds');
    expect(sent).toHaveLength(1);
  });

  test('**another browser tab leaves it recording**, until 1:00', async ({
    page,
    context,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => answered('Sixty seconds'));
    await page.clock.install();
    const box = await openAsk(page, priya);
    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(page.getByText('0:00 / 1:00')).toBeVisible();

    const other = await context.newPage();
    await other.bringToFront();
    // Headless Chromium calls every tab visible, so the page is told.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      Object.defineProperty(document, 'hidden', { value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      globalThis.dispatchEvent(new Event('blur'));
    });
    await page.clock.runFor(59_000);
    expect(sent).toHaveLength(0);
    await expect(
      page.getByRole('button', { name: 'Stop recording' }),
    ).toBeVisible();

    await page.clock.runFor(1_100);
    await expect(box).toHaveValue('Sixty seconds');
    expect(sent).toHaveLength(1);
  });

  test('**the wave moves with the voice**', async ({ page }) => {
    const { priya } = await tenant('dictation-ask');
    await openAsk(page, priya);
    const heights = () =>
      page
        .locator('[data-wave="moving"] > span')
        .evaluateAll((bars) => bars.map((bar) => bar.clientHeight));

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect.poll(async () => (await heights()).length).toBe(40);

    // The clip's words, well above the dots of silence.
    await expect
      .poll(async () => Math.max(...(await heights())), { timeout: 10_000 })
      .toBeGreaterThan(10);
  });

  test('**reloading asks first while recording and transcribing**, and only then', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    await transcribeWith(page, () => null);
    await openAsk(page, priya);
    const asked: string[] = [];
    page.on('dialog', async (dialog) => {
      asked.push(dialog.type());
      await dialog.dismiss();
    });
    // Closing asks as reloading does; staying keeps the page.
    const leave = () => page.close({ runBeforeUnload: true });

    await dictate(page);
    await expect(
      page.locator('#main').getByText('Transcribing…'),
    ).toBeVisible();
    await leave();
    await expect.poll(() => asked).toEqual(['beforeunload']);
    await settled(page);
    await page.getByRole('button', { name: 'Cancel transcribing' }).click();
    await page.getByRole('button', { name: 'Dictate' }).waitFor();
    await settled(page);

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(
      page.getByRole('button', { name: 'Stop recording' }),
    ).toBeVisible();
    await leave();
    await expect.poll(() => asked).toEqual(['beforeunload', 'beforeunload']);
    await settled(page);
    await page.getByRole('button', { name: 'Cancel recording' }).click();
    await page.getByRole('button', { name: 'Dictate' }).waitFor();

    await leave();
    await expect.poll(() => page.isClosed()).toBe(true);
    expect(asked).toHaveLength(2);
  });

  test('**a microphone lost while recording** has what was said transcribed', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const sent = await transcribeWith(page, () => answered('Half a sentence'));
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const open = devices.getUserMedia.bind(devices);
      devices.getUserMedia = async (constraints) => {
        const stream = await open(constraints);
        Object.assign(globalThis, { microphone: stream });
        return stream;
      };
    });
    const box = await openAsk(page, priya);
    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(
      page.getByRole('button', { name: 'Stop recording' }),
    ).toBeVisible();
    await page.waitForTimeout(1500);

    // As the browser does it: the track ends, then says so. Stopping it here
    // says nothing by itself.
    await page.evaluate(() => {
      const { microphone } = globalThis as unknown as {
        microphone: MediaStream;
      };
      const [track] = microphone.getTracks();
      track.stop();
      track.dispatchEvent(new Event('ended'));
    });

    await expect(box).toHaveValue('Half a sentence');
    expect(sent).toHaveLength(1);
    expect(sent[0].length).toBeGreaterThan(1000);
  });

  test('**three in a row**: each one’s words go after the last’s', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    const words = ['My desk', 'is broken,', 'please help.'];
    await transcribeWith(page, () => answered(words.shift()!));
    const box = await openAsk(page, priya);
    for (const shown of [
      'My desk',
      'My desk is broken,',
      'My desk is broken, please help.',
    ]) {
      await dictate(page, 700);
      await expect(box).toHaveValue(shown);
      await settled(page);
    }
  });

  test('**microphone access off** is a warning, and the box still takes typing', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    await page.context().clearPermissions();
    const box = await openAsk(page, priya);

    await page.getByRole('button', { name: 'Dictate' }).click();

    const alert = page.getByRole('alert').filter({
      hasText: 'Microphone access is off',
    });
    await expect(alert).toContainText(
      'To dictate, allow the microphone for this site in your browser’s settings. You can still type.',
    );
    await expect(alert.getByRole('button')).toHaveCount(0);
    await box.fill('Typed instead');
    await expect(box).toHaveValue('Typed instead');
    await accessible(page);
  });

  test.describe('a refused transcription is an inline alert', () => {
    const CASES = [
      {
        name: 'nothing heard has no Try again',
        reply: refused(422, 'No speech was heard!', 'NO_SPEECH'),
        text: 'No speech was heard!',
        retry: false,
      },
      {
        name: 'a failure',
        reply: refused(
          502,
          "The recording couldn't be transcribed!",
          'TRANSCRIPTION_FAILED',
        ),
        text: "The recording couldn't be transcribed!",
        retry: true,
      },
      {
        name: 'busy',
        reply: refused(
          503,
          'Voice transcription is busy. Try again in a moment!',
          'TRANSCRIPTION_BUSY',
        ),
        text: 'Voice transcription is busy. Try again in a moment!',
        retry: true,
      },
      {
        name: 'the rate limit, in the server’s words',
        reply: refused(429, 'Too many requests. Try again in 40 seconds!'),
        text: 'Too many requests. Try again in 40 seconds!',
        retry: true,
      },
      {
        name: 'no answer',
        reply: null,
        text: 'Check your connection and try again.',
        retry: true,
      },
    ];

    for (const { name, reply, text, retry } of CASES) {
      test(`**${name}**`, async ({ page }) => {
        const { priya } = await tenant('dictation-ask');
        await page.route(TRANSCRIPTIONS, (route) =>
          reply ? route.fulfill(reply) : route.abort('connectionfailed'),
        );
        const box = await openAsk(page, priya);

        await dictate(page);

        const alert = page.getByRole('alert').filter({
          hasText: NOT_TRANSCRIBED,
        });
        await expect(alert).toContainText(text);
        await expect(
          alert.getByRole('button', { name: 'Try again' }),
        ).toHaveCount(retry ? 1 : 0);
        await expect(box).toHaveValue('');
        await expect(box).not.toHaveAttribute('readonly');
        await accessible(page);

        // The alert goes when the mic is pressed again.
        await page.getByRole('button', { name: 'Dictate' }).click();
        await expect(alert).toBeHidden();
        await settled(page);
        await page.getByRole('button', { name: 'Cancel recording' }).click();
      });
    }
  });

  test('**Try again sends the same recording**, byte for byte', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    let calls = 0;
    const sent = await transcribeWith(page, () =>
      ++calls === 1
        ? refused(
            502,
            "The recording couldn't be transcribed!",
            'TRANSCRIPTION_FAILED',
          )
        : answered('Second time lucky'),
    );
    const box = await openAsk(page, priya);

    await dictate(page);
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect(box).toHaveValue('Second time lucky');
    expect(sent).toHaveLength(2);
    expect(sent[1].length).toBeGreaterThan(1000);
    // The multipart boundaries differ; the recording between them doesn't.
    const audio = (body: Buffer) => {
      const text = body.toString('latin1');
      const start = text.indexOf('\r\n\r\n', text.indexOf('name="audio"')) + 4;
      return text.slice(start, text.indexOf('\r\n--', start));
    };
    expect(audio(sent[1])).toBe(audio(sent[0]));
  });

  test('**Try again in a question brought from Knowledge, never focused, adds the words at its end**', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    let calls = 0;
    await transcribeWith(page, () =>
      ++calls === 1
        ? refused(
            502,
            "The recording couldn't be transcribed!",
            'TRANSCRIPTION_FAILED',
          )
        : answered('in March'),
    );
    await page.addInitScript(() =>
      sessionStorage.setItem('synapsedesk.ask', 'Can I start'),
    );
    const box = await openAsk(page, priya);
    await expect(box).toHaveValue('Can I start');

    await dictate(page);
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect(box).toHaveValue('Can I start in March');
  });

  test('**words past 20,000 characters insert nothing**, and say so', async ({
    page,
  }) => {
    const { priya } = await tenant('dictation-ask');
    await transcribeWith(page, () => answered('one word too many'));
    const box = await openAsk(page, priya);
    const full = 'a'.repeat(19_990);
    await box.fill(full);

    await dictate(page);

    const alert = page.getByRole('alert').filter({
      hasText: 'Couldn’t add your words',
    });
    await expect(alert).toContainText(
      'Your message would be over 20,000 characters. Shorten it, then try again.',
    );
    await expect(
      alert.getByRole('button', { name: 'Try again' }),
    ).toBeVisible();
    await expect(box).toHaveValue(full);
    await accessible(page);
  });
});

test.describe('the reply box', () => {
  test('**the requester dictates a reply**, through speech-service, unsent', async ({
    page,
  }) => {
    const { priya, tickets } = await tenant('dictation-reply');
    await openTicket(page, priya, tickets.desk);
    const box = page.getByRole('textbox', { name: 'Message' });
    const posted: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/messages$/u.test(request.url())) {
        posted.push(request.url());
      }
    });

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(page.getByRole('button', { name: 'Send' })).toBeHidden();
    await accessible(page);
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: 'Stop recording' }).click();

    await expect(box).toHaveValue(/red|haired|mountain|man/i, {
      timeout: 30_000,
    });
    await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(posted).toEqual([]);
    await accessible(page);
  });

  test('**the agent’s toolbar**: Preview goes first, Preview and Draft with AI wait, Reply and Internal note still switch', async ({
    page,
  }) => {
    const { maya, tickets } = await tenant('dictation-reply');
    const sent = await transcribeWith(page, () => answered('Approved'));
    await openTicket(page, maya, tickets.desk);
    const box = page.getByRole('textbox', { name: 'Reply to Priya' });
    await box.fill('Your desk is');
    await page.getByRole('button', { name: 'Preview' }).click();

    await page.getByRole('button', { name: 'Dictate' }).click();
    await expect(box).toBeVisible();
    await expect(page.getByRole('button', { name: 'Preview' })).toBeDisabled();
    await expect(
      page.getByRole('button', { name: 'Draft with AI' }),
    ).toBeDisabled();
    await page.getByRole('radio', { name: 'Internal note' }).click();
    await page.getByRole('radio', { name: 'Reply' }).click();
    await accessible(page);
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Stop recording' }).click();

    await expect(box).toHaveValue('Your desk is Approved');
    await expect(page.getByRole('button', { name: 'Preview' })).toBeEnabled();
    expect(sent[0].toString('latin1')).toMatch(
      /name="surface"\r\n\r\nTICKET_REPLY\r\n/u,
    );
  });

  test('a refusal sits inside the box, above the text', async ({ page }) => {
    const { maya, tickets } = await tenant('dictation-reply');
    await transcribeWith(page, () =>
      refused(
        503,
        'Voice transcription is busy. Try again in a moment!',
        'TRANSCRIPTION_BUSY',
      ),
    );
    await openTicket(page, maya, tickets.desk);

    await dictate(page);

    const form = page.getByRole('form', { name: 'Reply to Priya' });
    await expect(
      form.getByRole('alert').filter({ hasText: NOT_TRANSCRIBED }),
    ).toBeVisible();
    await accessible(page);
  });
});

test.describe('AI usage', () => {
  const withUsage = (page: Page, totals: Record<string, number>) =>
    page.route('**/api/v1/analytics/ai-usage*', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { data: object };
      await route.fulfill({
        response,
        json: { ...body, data: { ...body.data, ...totals } },
      });
    });

  test('**the Voice recordings tile** counts the cycle’s recordings in minutes', async ({
    page,
  }) => {
    const { maya } = await tenant('dictation-usage');
    await withUsage(page, {
      totalTranscriptions: 312,
      totalTranscriptionMs: 8_880_000,
    });
    await signInAs(page, maya);
    await page.goto('/analytics/ai-usage');

    const tile = page.getByRole('term').filter({ hasText: 'Voice recordings' });
    await expect(tile).toBeVisible();
    await expect(page.getByText('312', { exact: true })).toBeVisible();
    await expect(
      page.getByText('148 minutes of audio this cycle'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'About voice recordings' }).hover();
    await expect(page.getByRole('tooltip')).toContainText(
      /Recordings turned into text since \w{3} \d{1,2}, \d{4}\. They don’t use the AI allowance\./u,
    );
    await accessible(page);
  });

  test('**no recordings yet** is a dash', async ({ page }) => {
    const { maya } = await tenant('dictation-usage');
    await withUsage(page, { totalTranscriptions: 0, totalTranscriptionMs: 0 });
    await signInAs(page, maya);
    await page.goto('/analytics/ai-usage');

    await expect(page.getByText('No recordings yet this cycle')).toBeVisible();
    await accessible(page);
  });
});

/**
 * Send comes back where Cancel was, so a press meant for Cancel can land on it
 * with the person's unfinished text in the box.
 */
test.describe('Send, just after the voice bar goes', () => {
  const surfaces = [
    {
      name: 'Ask',
      send: 'Ask',
      open: async (page: Page) =>
        openAsk(page, (await tenant('dictation-ask')).priya),
    },
    {
      name: 'a reply',
      send: 'Send reply',
      open: async (page: Page) => {
        const { maya, tickets } = await tenant('dictation-reply');
        await openTicket(page, maya, tickets.desk);
        return page.getByRole('textbox', { name: 'Reply to Priya' });
      },
    },
  ];

  /** Every question or message this page posts, answered by nobody. */
  const catchSends = async (page: Page) => {
    const sends: string[] = [];
    await page.route(/\/(chat\/conversations|messages)$/u, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      sends.push(route.request().url());
      await route.abort();
    });
    return sends;
  };

  for (const { name, send, open } of surfaces) {
    test(`**${name}: a double click on Cancel sends nothing**, and Send works after`, async ({
      page,
    }) => {
      await transcribeWith(page, () => null);
      const box = await open(page);
      const sends = await catchSends(page);
      await box.fill('Unfinished words about my desk');

      await dictate(page);
      await settled(page);
      await page
        .getByRole('button', { name: 'Cancel transcribing' })
        .dblclick();

      await expect(page.getByRole('button', { name: 'Dictate' })).toBeVisible();
      await settled(page);
      await expect(box).toHaveValue('Unfinished words about my desk');
      expect(sends).toEqual([]);

      await page.getByRole('button', { name: send, exact: true }).click();
      await expect.poll(() => sends.length).toBeGreaterThan(0);
    });

    test(`**${name}: Cancel pressed as the words arrive sends nothing**, and Ctrl+Enter works after`, async ({
      page,
    }) => {
      let arrive = () => {};
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      await page.route(TRANSCRIPTIONS, async (route) => {
        await arrived;
        await route.fulfill(answered('Maya'));
      });
      const box = await open(page);
      const sends = await catchSends(page);
      await box.fill('Unfinished words about');

      await dictate(page);
      const cancel = page.getByRole('button', { name: 'Cancel transcribing' });
      const { x, y, width, height } = (await cancel.boundingBox())!;
      await page.mouse.move(x + width / 2, y + height / 2);
      arrive();
      await expect(box).toHaveValue('Unfinished words about Maya');
      await page.mouse.click(x + width / 2, y + height / 2);

      await settled(page);
      await expect(box).toHaveValue('Unfinished words about Maya');
      expect(sends).toEqual([]);

      await box.press('Control+Enter');
      await expect.poll(() => sends.length).toBeGreaterThan(0);
    });
  }
});
