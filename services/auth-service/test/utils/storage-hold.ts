import { waitFor } from '@synapsedesk/testing/wait';
import type { E2eFixture } from './bootstrap';

/**
 * Holds the next storage read-URL call open until `release()`, so a row can
 * look at the database while a session answer waits on storage-service, the
 * one slow peer an answer needs.
 *
 * @example const held = holdStorage(fx); const pending = auth.refreshToken(…); await held.reached(); …; held.release(); await pending;
 */
export function holdStorage(fx: E2eFixture): {
  reached: () => Promise<void>;
  release: () => void;
} {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const before = fx.storage.resolveReadUrls.mock.calls.length;
  fx.storage.resolveReadUrls.mockImplementationOnce(async () => {
    await released;
    return {};
  });
  return {
    reached: () =>
      waitFor(() => fx.storage.resolveReadUrls.mock.calls.length > before),
    release,
  };
}
