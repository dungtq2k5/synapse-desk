import { WAVE_BAR_MS } from '@synapsedesk/client-logic';
import { expect, type Page } from '@playwright/test';

/** 4 seconds of ordinary speech, a peak in dBFS per bar of the wave. */
export const SPEAKING = [
  -36, -30, -22, -17, -15, -19, -26, -33, -38, -31, -21, -14, -11, -13, -18,
  -24, -28, -20, -16, -22, -30, -37, -40, -34, -25, -16, -10, -9, -14, -20, -17,
  -23, -29, -21, -15, -12, -16, -22, -19, -25,
];

/**
 * A microphone for the screens' browser, whose headless shell captures no
 * media: it records nothing, at once, or access to it is refused. The wave
 * hears `levels`, a peak in dBFS per bar, over and over; silence by default.
 * Call it before the page loads.
 *
 * @example await fakeMicrophone(page, 'refused');
 */
export async function fakeMicrophone(
  page: Page,
  access: 'allowed' | 'refused' = 'allowed',
  levels: readonly number[] = [-100],
): Promise<void> {
  await page.addInitScript(
    ({ allowed, peaks }) => {
      class FakeRecorder {
        static readonly isTypeSupported = () => true;
        readonly mimeType = 'audio/webm';
        state = 'inactive';
        ondataavailable: ((event: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        start() {
          this.state = 'recording';
        }
        stop() {
          this.state = 'inactive';
          this.ondataavailable?.({ data: new Blob(['voice']) });
          this.onstop?.();
        }
      }
      class FakeContext {
        readonly sampleRate = 48_000;
        readonly close = () => Promise.resolve();
        readonly createMediaStreamSource = () => ({
          connect: () => undefined,
        });
        readonly createAnalyser = () => {
          let bar = 0;
          return {
            fftSize: 2048,
            getFloatTimeDomainData: (samples: Float32Array) => {
              samples.fill(10 ** (peaks[bar % peaks.length] / 20));
              bar += 1;
            },
          };
        };
      }
      Object.defineProperty(globalThis, 'MediaRecorder', {
        value: FakeRecorder,
      });
      Object.defineProperty(globalThis, 'AudioContext', { value: FakeContext });
      navigator.mediaDevices.getUserMedia = () =>
        allowed
          ? Promise.resolve(new MediaStream())
          : Promise.reject(new DOMException('Refused', 'NotAllowedError'));
    },
    { allowed: access === 'allowed', peaks: [...levels] },
  );
}

/**
 * Presses the mic and holds the recording at 0:12, as the design draws it,
 * after whole turns of {@link SPEAKING}. The clock is stopped before the press,
 * so the wave has moved the same number of bars on every run. The page's clock
 * must be installed (`page.clock.install()`) before it loads.
 */
export async function recordToTwelveSeconds(page: Page): Promise<void> {
  expect((12_000 / WAVE_BAR_MS) % SPEAKING.length).toBe(0);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await page.getByRole('button', { name: 'Dictate' }).click();
  await expect(page.getByText('0:00 / 1:00')).toBeVisible();
  // Off the mic's place, where Cancel would be drawn hovered.
  await page.mouse.move(0, 0);
  await page.clock.runFor(12_000);
  await expect(page.getByText('0:12 / 1:00')).toBeVisible();
}
