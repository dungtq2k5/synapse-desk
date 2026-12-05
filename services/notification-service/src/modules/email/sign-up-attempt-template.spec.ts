import { EmailTemplateName } from '@synapsedesk/contracts';
import { renderEmail } from './email.templates';

describe('the sign-up attempt email', () => {
  const rendered = renderEmail(
    {
      template: EmailTemplateName.SIGN_UP_ATTEMPT,
      to: 'ada@acme.test',
      data: {
        fullName: '<Ada>',
        origin: { ip: '203.0.113.7', userAgent: 'Firefox' },
      },
    },
    {
      appName: 'SynapseDesk',
      appWebUrl: 'https://app.example.test',
      supportEmail: 'support@example.test',
    },
  );

  it('links to sign in and to reset the password, in both parts', () => {
    for (const part of [rendered.html, rendered.text]) {
      expect(part).toContain('https://app.example.test/login');
      expect(part).toContain('https://app.example.test/forgot-password');
    }
  });

  it('says where the attempt came from, and escapes the name', () => {
    expect(rendered.html).toContain('203.0.113.7');
    expect(rendered.html).toContain('&lt;Ada&gt;');
    expect(rendered.html).not.toContain('<Ada>');
  });

  const plain = 'It already has one, so no new account was made.';

  it('says the address already has an account, in both parts', () => {
    for (const part of [rendered.html, rendered.text]) {
      expect(part).toContain(plain);
      expect(part).not.toContain('the most one address can have');
    }
  });

  it('at the cap, says why instead, in both parts', () => {
    const atCap = renderEmail(
      {
        template: EmailTemplateName.SIGN_UP_ATTEMPT,
        to: 'ada@acme.test',
        data: {
          fullName: 'Ada',
          origin: { ip: '203.0.113.7', userAgent: 'Firefox' },
          atAccountCap: true,
        },
      },
      {
        appName: 'SynapseDesk',
        appWebUrl: 'https://app.example.test',
        supportEmail: 'support@example.test',
      },
    );
    for (const part of [atCap.html, atCap.text]) {
      expect(part).toContain(
        'It already has 5 accounts with a password, the most one address can have, so no new account was made.',
      );
      expect(part).not.toContain(plain);
    }
  });
});
