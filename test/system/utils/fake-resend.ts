/**
 * @file Resend, for the test stack: the shared fake (`@synapsedesk/testing`),
 * on a free port, which the stack's services are told about through
 * `RESEND_BASE_URL`. Never a fixed one: two checkouts' runs at once would
 * collide on it.
 */
// Relative: Jest loads a global setup, and what it imports, without the
// config's moduleNameMapper, and this package has no build to resolve to.
import {
  startFakeResend as startFake,
  type FakeResend,
} from '../../../packages/testing/src/fake-resend';

export { FAKE_RESEND_API_KEY } from '../../../packages/testing/src/fake-resend';

let running: FakeResend | null = null;

/**
 * Starts the fake on a free port and returns its URL; a second call while it
 * runs returns the same one.
 *
 * @example useTestProviders(await startFakeResend());
 */
export async function startFakeResend(): Promise<string> {
  running ??= await startFake(0);
  return running.url;
}

/**
 * Stops the fake, and says what it saw: the sends it recorded, and any call it
 * refused, which a service made and the fake doesn't serve.
 */
export async function stopFakeResend(): Promise<void> {
  const stopping = running;
  running = null;
  if (!stopping) return;
  const { sent, refused } = stopping.record;
  console.log(
    `Fake Resend: ${sent.length} sent, ${refused.length} refused${refused.length > 0 ? ` (${[...new Set(refused)].join(', ')})` : ''}.`,
  );
  await stopping.close();
}
