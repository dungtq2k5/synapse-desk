import { EmailTemplateName, type EmailContent } from '@synapsedesk/contracts';
import { renderEmail } from './email.templates';

/** The account emails no other spec renders: what each says, in both parts. */
describe('the account emails', () => {
  const branding = {
    appName: 'SynapseDesk',
    appWebUrl: 'https://app.example.test',
    supportEmail: 'support@example.test',
  };
  const origin = { ip: '203.0.113.7', userAgent: 'Firefox' };
  const render = (command: Omit<EmailContent, 'to'>) =>
    renderEmail({ ...command, to: 'ada@acme.test' } as EmailContent, branding);

  describe('the layout every email shares', () => {
    const { html } = render({
      template: EmailTemplateName.SECURITY_ALERT,
      data: {
        fullName: 'Ada',
        headline: `Tom & "Jerry's" <b>`,
        detail: 'Two-step was turned off.',
        origin,
      },
    });

    it('**escapes every character HTML reads**, in the heading', () => {
      expect(html).toContain('Tom &amp; &quot;Jerry&#39;s&quot; &lt;b&gt;');
      expect(html).not.toContain('<b>');
    });

    it('names the app and the support address', () => {
      expect(html).toContain('SynapseDesk');
      expect(html).toContain('href="mailto:support@example.test"');
    });
  });

  describe('where a security email came from', () => {
    it('**names the device and address**, or says they are unknown', () => {
      const known = render({
        template: EmailTemplateName.PASSWORD_CHANGED,
        data: { fullName: 'Ada', revokedSessionCount: 3, origin },
      });
      const unknown = render({
        template: EmailTemplateName.PASSWORD_CHANGED,
        data: {
          fullName: 'Ada',
          revokedSessionCount: 3,
          origin: { ip: '', userAgent: '' },
        },
      });

      for (const part of [known.html, known.text]) {
        expect(part).toContain('Firefox');
        expect(part).toContain('203.0.113.7');
        expect(part).toContain('password change');
      }
      expect(unknown.html).toContain('<strong>an unknown device</strong>');
      expect(unknown.html).toContain('IP <strong>unknown</strong>');
      expect(unknown.text).toContain(
        'came from an unknown device at IP unknown.',
      );
    });
  });

  it('**the verification email carries the code and its expiry**', () => {
    const email = render({
      template: EmailTemplateName.EMAIL_VERIFICATION,
      data: { fullName: 'Ada', code: '482913', expiresInMinutes: 15 },
    });

    expect(email.subject).toBe('Your SynapseDesk verification code');
    expect(email.html).toContain('482913');
    expect(email.html).toContain('It expires in 15 minutes.');
    expect(email.text).toBe(
      'Hi Ada, your SynapseDesk verification code is 482913. It expires in 15 minutes.',
    );
  });

  describe('the password reset email', () => {
    const link = (organizationName: string) => ({
      organizationName,
      url: `https://app.example.test/reset?t=${organizationName}`,
    });

    it('**one workspace: one link, no workspace heading**', () => {
      const email = render({
        template: EmailTemplateName.PASSWORD_RESET,
        data: {
          fullName: 'Ada',
          links: [link('Acme')],
          expiresInMinutes: 30,
          origin,
        },
      });

      expect(email.subject).toBe('Reset your SynapseDesk password');
      expect(email.html).toContain(
        'use the link below to choose a new password',
      );
      expect(email.html).toContain('https://app.example.test/reset?t=Acme');
      expect(email.html).not.toContain('font-weight:600;">Acme</p>');
      expect(email.text).toContain(
        'Acme: https://app.example.test/reset?t=Acme',
      );
      expect(email.text).toContain('Each link expires in 30 minutes');
    });

    it('**several workspaces: each named over its own link**', () => {
      const email = render({
        template: EmailTemplateName.PASSWORD_RESET,
        data: {
          fullName: 'Ada',
          links: [link('Acme'), link('Globex')],
          expiresInMinutes: 30,
          origin,
        },
      });

      expect(email.html).toContain('this address is used by 2 workspaces');
      expect(email.html).toContain('font-weight:600;">Acme</p>');
      expect(email.html).toContain('font-weight:600;">Globex</p>');
      expect(email.text).toContain(
        'Acme: https://app.example.test/reset?t=Acme\nGlobex: https://app.example.test/reset?t=Globex',
      );
    });
  });

  it('**the password-changed email counts the devices signed out**', () => {
    const email = render({
      template: EmailTemplateName.PASSWORD_CHANGED,
      data: { fullName: 'Ada', revokedSessionCount: 3, origin },
    });

    expect(email.subject).toBe('Your SynapseDesk password was changed');
    expect(email.html).toContain('<strong>3</strong> device(s)');
    expect(email.text).toContain('3 device(s) were signed out');
  });

  it('**the security alert leads with its headline and says its detail**', () => {
    const email = render({
      template: EmailTemplateName.SECURITY_ALERT,
      data: {
        fullName: 'Ada',
        headline: 'Two-step was turned off',
        detail: 'Two-step sign-in is now off for your account.',
        origin,
      },
    });

    expect(email.subject).toBe(
      'SynapseDesk security alert: Two-step was turned off',
    );
    expect(email.html).toContain(
      'Two-step sign-in is now off for your account.',
    );
    expect(email.text).toContain(
      'Hi Ada, Two-step sign-in is now off for your account.',
    );
  });

  it('**the inbound rejection points at the portal**', () => {
    const email = render({
      template: EmailTemplateName.INBOUND_REJECTED,
      data: {
        reason: 'UNROUTABLE',
        portalUrl: 'https://app.example.test/portal',
        organizationName: null,
      },
    } as Omit<EmailContent, 'to'>);

    expect(email.subject).toBe('SynapseDesk: We could not accept your email');
    expect(email.html).toContain('href="https://app.example.test/portal"');
    expect(email.text).toContain('https://app.example.test/portal');
    expect(email.text).toContain(
      'Please open a request through the portal instead',
    );
  });

  it('**the quota alert carries its headline and detail**', () => {
    const email = render({
      template: EmailTemplateName.QUOTA_ALERT,
      data: {
        fullName: 'Ada',
        headline: 'AI budget 80% used',
        detail: 'Plan ahead.',
      },
    });

    expect(email.subject).toBe('SynapseDesk: AI budget 80% used');
    expect(email.text).toBe('AI budget 80% used\n\nHi Ada,\n\nPlan ahead.');
  });

  describe('the welcome email', () => {
    it('**names the workspace joined**, or a new one', () => {
      const joined = render({
        template: EmailTemplateName.WELCOME,
        data: { fullName: 'Ada', organizationName: 'Acme', origin },
      });
      const fresh = render({
        template: EmailTemplateName.WELCOME,
        data: { fullName: 'Ada', organizationName: null, origin },
      });

      expect(joined.subject).toBe('Welcome to SynapseDesk');
      expect(joined.html).toContain('the <strong>Acme</strong> workspace');
      expect(fresh.html).toContain('your new workspace');
      expect(joined.text).toContain('https://app.example.test');
      expect(joined.text).toContain('registration');
    });
  });

  it('**a workspace’s name is escaped once**, in the heading as in the text', () => {
    const organizationName = 'Acme & Co';
    const emails = [
      render({
        template: EmailTemplateName.ORGANIZATION_CREATED,
        data: {
          fullName: 'Ada',
          organizationName,
          setPasswordUrl: 'https://app.example.test/set',
          expiresInDays: 7,
        },
      }),
      render({
        template: EmailTemplateName.INVITATION,
        data: {
          inviterName: 'Ada',
          organizationName,
          roleNames: [],
          acceptUrl: 'https://app.example.test/accept',
          expiresAt: '2026-12-30T00:00:00.000Z',
          origin,
        },
      }),
    ];

    for (const { html } of emails) {
      expect(html).toMatch(/<h1[^>]*>(Welcome to|Join) Acme &amp; Co<\/h1>/);
      expect(html).not.toContain('&amp;amp;');
    }
  });

  it('**an organization link expiring in one day says “1 day”**, otherwise days', () => {
    const created = (expiresInDays: number) =>
      render({
        template: EmailTemplateName.ORGANIZATION_CREATED,
        data: {
          fullName: 'Ada',
          organizationName: 'Acme',
          setPasswordUrl: 'https://app.example.test/set',
          expiresInDays,
        },
      });

    expect(created(1).text).toContain('expires in 1 day.');
    expect(created(1).html).toContain('expires in 1 day.');
    expect(created(3).text).toContain('expires in 3 days.');
  });

  it('**an invitation names the roles it grants**, and none when it grants none', () => {
    const invite = (roleNames: string[]) =>
      render({
        template: EmailTemplateName.INVITATION,
        data: {
          organizationName: 'Acme',
          inviterName: 'Maya',
          roleNames,
          acceptUrl: 'https://app.example.test/accept',
          expiresAt: '2026-12-20T00:00:00.000Z',
          origin,
        },
      });

    expect(invite(['Agent', '<Admin>']).html).toContain(
      'on SynapseDesk as Agent, &lt;Admin&gt;.',
    );
    expect(invite(['Agent', 'Admin']).text).toContain(
      'Maya invited you to join Acme on SynapseDesk as Agent, Admin.',
    );
    expect(invite([]).text).toContain(
      'Maya invited you to join Acme on SynapseDesk.\n',
    );
  });
});
