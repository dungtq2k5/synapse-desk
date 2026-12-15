/**
 * @file Resend, for the test stack: the shared fake (`@synapsedesk/testing`),
 * on a fixed port the stack's services are told about.
 *
 * Every send is recorded, and `GET /__sent` answers the record, so a row in
 * another process can assert on a mail that went out.
 */
// Relative: Jest loads a global setup, and what it imports, without the
// config's moduleNameMapper, and this package has no build to resolve to.
import {
  startFakeResend as startFake,
  type FakeResend,
  type FakeResendRecord,
} from '../../../packages/testing/src/fake-resend';

export {
  FAKE_RESEND_API_KEY,
  type FakeResendRecord,
  type SentMail,
} from '../../../packages/testing/src/fake-resend';

/** Where it listens: beside the fake Stripe's 12111. */
export const FAKE_RESEND_PORT = Number(process.env.FAKE_RESEND_PORT ?? 12112);
export const FAKE_RESEND_URL = `http://localhost:${FAKE_RESEND_PORT}`;

let running: FakeResend | null = null;

/** Starts the fake; a second call while it runs does nothing. */
export async function startFakeResend(): Promise<void> {
  running ??= await startFake(FAKE_RESEND_PORT);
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

/** What the running fake has recorded, from any process. */
export async function fakeResendRecord(): Promise<FakeResendRecord> {
  const response = await fetch(`${FAKE_RESEND_URL}/__sent`);
  return (await response.json()) as FakeResendRecord;
}
