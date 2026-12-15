import {
  RESEND_INBOUND_CLIENT,
  type ResendInboundClient,
} from '../../src/modules/inbound-email/resend-inbound.client';
import { bootstrapE2eTest, E2eFixture } from '../utils';

/**
 * No call leaves the machine: the Resend SDK points at the suite's fake, so a
 * fetch no row stubbed is recorded there (refused, `501`) rather than
 * reaching Resend's production API.
 */
describe('the inbound mail provider is a fake (e2e)', () => {
  let fx: E2eFixture;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  }, 30_000);

  afterAll(() => fx.close());

  it('a real fetch lands at the fake Resend, not at Resend', async () => {
    const client = fx.app.get<ResendInboundClient>(RESEND_INBOUND_CLIENT, {
      strict: false,
    });

    // The SDK reports an API error on the console as well as returning it.
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    const { error } = await client.emails.receiving.get('email-1');

    expect(error).toMatchObject({ statusCode: 501 });
    expect(logged).toHaveBeenCalledWith(
      '[Resend API Error]:',
      expect.anything(),
    );
    logged.mockRestore();
    expect(fx.resend.record.refused).toEqual(['GET /emails/receiving/email-1']);
  });
});
