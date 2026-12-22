import type { Page } from '@playwright/test';

/**
 * A microphone for the screens' browser, whose headless shell captures no
 * media: it records nothing, at once, or access to it is refused. Call it
 * before the page loads.
 *
 * @example await fakeMicrophone(page, 'refused');
 */
export async function fakeMicrophone(
  page: Page,
  access: 'allowed' | 'refused' = 'allowed',
): Promise<void> {
  await page.addInitScript((allowed) => {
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
    Object.defineProperty(globalThis, 'MediaRecorder', { value: FakeRecorder });
    navigator.mediaDevices.getUserMedia = () =>
      allowed
        ? Promise.resolve(new MediaStream())
        : Promise.reject(new DOMException('Refused', 'NotAllowedError'));
  }, access === 'allowed');
}
