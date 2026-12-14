import type { FakeResendRecord } from '@synapsedesk/testing/fake-resend';
import { environmentFor } from '../utils/gateway';

/**
 * No call leaves the machine: every gateway this run launches gets
 * `RESEND_BASE_URL` pointing at the run's fake Resend (started in
 * `global-setup.ts`), unless a suite hands it a vendor of its own.
 */
describe('the gateway sends to a fake Resend', () => {
  it('a launch with no vendor of its own points Resend at the fake, which records the send', async () => {
    const url = environmentFor({}).RESEND_BASE_URL;
    expect(url).toMatch(/^http:\/\/localhost:\d+$/);

    const sent = await fetch(`${url}/emails`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'stranger@acme.test', subject: 'Leaked' }),
    });
    const record = (await (
      await fetch(`${url}/__sent`)
    ).json()) as FakeResendRecord;

    expect(sent.status).toBe(200);
    expect(record.sent).toContainEqual(
      expect.objectContaining({
        to: ['stranger@acme.test'],
        subject: 'Leaked',
      }),
    );
  });

  it('a suite’s own vendor still wins', () => {
    expect(
      environmentFor({ RESEND_BASE_URL: 'http://localhost:1' }).RESEND_BASE_URL,
    ).toBe('http://localhost:1');
  });
});
