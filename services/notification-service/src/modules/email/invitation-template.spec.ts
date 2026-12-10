import { EmailTemplateName } from '@synapsedesk/contracts';
import { renderEmail } from './email.templates';

describe('the invitation email', () => {
  const rendered = renderEmail(
    {
      template: EmailTemplateName.INVITATION,
      to: 'ada@acme.test',
      data: {
        organizationName: 'Acme',
        inviterName: 'Maya Chen',
        roleNames: ['Agent'],
        acceptUrl: 'https://app.example.test/invite/x',
        expiresAt: '2026-12-17T10:00:00.000Z',
        origin: { ip: '203.0.113.7', userAgent: 'Firefox' },
      },
    },
    {
      appName: 'SynapseDesk',
      appWebUrl: 'https://app.example.test',
      supportEmail: 'support@example.test',
    },
  );

  it('**writes when it expires as a person reads it, in UTC and saying so, in both parts**', () => {
    for (const part of [rendered.html, rendered.text]) {
      expect(part).toContain('Dec 17, 2026, 10:00 AM UTC');
      expect(part).not.toContain('2026-12-17T10:00:00.000Z');
    }
  });
});
