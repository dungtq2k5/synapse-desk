import {
  EmailTemplateName,
  InboundRejectionReason,
} from '@synapsedesk/contracts';
import { bootstrapE2eTest, E2eFixture } from '../utils/bootstrap';
import { EmailService } from '../../src/modules/email/email.service';

/**
 * No send leaves the machine: the Resend SDK points at the suite's fake, so a
 * send no row stubbed is recorded there rather than reaching Resend.
 */
describe('the email provider is a fake (e2e)', () => {
  let fx: E2eFixture;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  }, 30_000);

  afterAll(() => fx.close());

  it('a real send lands at the fake Resend, not at Resend', async () => {
    await fx.moduleRef.get(EmailService).send({
      sendId: 'provider-fake-row',
      template: EmailTemplateName.INBOUND_REJECTED,
      to: 'stranger@acme.test',
      data: {
        reason: InboundRejectionReason.SENDER_NOT_PERMITTED,
        portalUrl: 'http://localhost:5173',
        organizationName: null,
      },
    });

    expect(fx.resend.record.sent).toEqual([
      expect.objectContaining({ to: ['stranger@acme.test'] }),
    ]);
    expect(fx.resend.record.refused).toEqual([]);
  });
});
