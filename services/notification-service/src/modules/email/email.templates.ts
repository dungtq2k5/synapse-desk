import {
  EmailTemplateName,
  NotificationOrigin,
  EmailContent,
  MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
  WEB_ROUTES,
  dateTimeText,
} from '@synapsedesk/contracts';

/** Everything a template needs that comes from config rather than the event. */
export type TemplateBranding = {
  appName: string;
  appWebUrl: string;
  supportEmail: string;
};

export type RenderedEmail = {
  subject: string;
  html: string;
  /** Plain-text alternative. Some clients render it, and spam filters weigh
   * multipart messages more kindly than HTML-only ones. */
  text: string;
};

/**
 * Templates as functions rather than.hbs files on purpose: a templating engine
 * would need its files copied into `dist` via nest-cli assets config, and a
 * missing asset only fails at send time in production. These fail at compile
 * time instead, and the discriminated `EmailContent` means each renderer can
 * only reach the variables its own template actually has.
 */
export function renderEmail(
  command: EmailContent,
  branding: TemplateBranding,
): RenderedEmail {
  switch (command.template) {
    case EmailTemplateName.WELCOME:
      return welcome(command.data, branding);
    case EmailTemplateName.SIGN_UP_ATTEMPT:
      return signUpAttempt(command.data, branding);
    case EmailTemplateName.EMAIL_VERIFICATION:
      return emailVerification(command.data, branding);
    case EmailTemplateName.PASSWORD_RESET:
      return passwordReset(command.data, branding);
    case EmailTemplateName.ORGANIZATION_CREATED:
      return organizationCreated(command.data, branding);
    case EmailTemplateName.PASSWORD_CHANGED:
      return passwordChanged(command.data, branding);
    case EmailTemplateName.INVITATION:
      return invitation(command.data, branding);
    case EmailTemplateName.SECURITY_ALERT:
      return securityAlert(command.data, branding);
    case EmailTemplateName.INBOUND_REJECTED:
      return inboundRejected(command.data, branding);
    // One layout for both — see `thresholdAlert`.
    case EmailTemplateName.QUOTA_ALERT:
    case EmailTemplateName.LIMIT_ALERT:
      return thresholdAlert(command.data, branding);
    case EmailTemplateName.PAYMENT_FAILED:
      return paymentFailed(command.data, branding);
    case EmailTemplateName.PLAN_CHANGED:
      return planChanged(command.data, branding);
  }
}

/**
 * Escapes user-controlled values before interpolation.
 *
 * `fullName` comes straight from a registration form, so without this a name of
 * `<img onerror=...>` becomes live markup in whatever webmail renders the
 * message. Email HTML is still HTML.
 */
function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Inline styles and a table-free single column: Outlook ignores `<style>` blocks
 * and most clients strip external CSS, so anything not inlined simply does not
 * apply.
 */
function layout(
  branding: TemplateBranding,
  heading: string,
  bodyHtml: string,
): string {
  return `<div style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(16,24,40,.1);">
    <div style="padding:20px 28px;background:#111827;color:#ffffff;font-size:18px;font-weight:600;">
      ${esc(branding.appName)}
    </div>
    <div style="padding:28px;color:#111827;font-size:15px;line-height:1.6;">
      <h1 style="margin:0 0 16px;font-size:20px;font-weight:600;color:#111827;">${esc(heading)}</h1>
      ${bodyHtml}
    </div>
    <div style="padding:18px 28px;background:#f9fafb;color:#6b7280;font-size:12px;line-height:1.5;">
      Need help? Contact
      <a href="mailto:${esc(branding.supportEmail)}" style="color:#2563eb;text-decoration:none;">${esc(branding.supportEmail)}</a>.
      <br />This is an automated message — please do not reply directly.
    </div>
  </div>
</div>`;
}

function button(url: string, label: string): string {
  return `<p style="margin:24px 0;">
  <a href="${esc(url)}" style="display:inline-block;padding:12px 22px;background:#2563eb;color:#ffffff;font-weight:600;font-size:15px;border-radius:8px;text-decoration:none;">${esc(label)}</a>
</p>
<p style="margin:0 0 8px;color:#6b7280;font-size:13px;">If the button does not work, paste this into your browser:</p>
<p style="margin:0;word-break:break-all;font-size:13px;"><a href="${esc(url)}" style="color:#2563eb;">${esc(url)}</a></p>`;
}

function codeBlock(code: string): string {
  return `<p style="margin:24px 0;font-size:30px;font-weight:700;letter-spacing:6px;color:#111827;">${esc(code)}</p>`;
}

/** The "if this wasn't you" footer that makes security mail actionable. */
function originNotice(
  origin: NotificationOrigin,
  branding: TemplateBranding,
  action: string,
): string {
  return `<div style="margin-top:28px;padding:14px 16px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:6px;">
  <p style="margin:0 0 6px;font-weight:600;color:#991b1b;font-size:14px;">Wasn't you?</p>
  <p style="margin:0;color:#7f1d1d;font-size:13px;line-height:1.5;">
    This ${esc(action)} came from <strong>${esc(origin.userAgent || 'an unknown device')}</strong>
    at IP <strong>${esc(origin.ip || 'unknown')}</strong>.
    If you did not do this, change your password immediately and contact
    <a href="mailto:${esc(branding.supportEmail)}" style="color:#991b1b;">${esc(branding.supportEmail)}</a>.
  </p>
</div>`;
}

function textOrigin(origin: NotificationOrigin, action: string): string {
  return `\n\nWasn't you? This ${action} came from ${origin.userAgent || 'an unknown device'} at IP ${origin.ip || 'unknown'}. If you did not do this, change your password immediately.`;
}

type Data<T extends EmailTemplateName> = Extract<
  EmailContent,
  { template: T }
>['data'];

function welcome(
  data: Data<EmailTemplateName.WELCOME>,
  branding: TemplateBranding,
): RenderedEmail {
  const workspace = data.organizationName
    ? `the <strong>${esc(data.organizationName)}</strong> workspace`
    : 'your new workspace';

  return {
    subject: `Welcome to ${branding.appName}`,
    html: layout(
      branding,
      `Welcome, ${data.fullName}`,
      `<p style="margin:0 0 12px;">Your ${branding.appName} account is ready. You have been added to ${workspace}.</p>
       <p style="margin:0;">Verify your email address to unlock everything — we will send a code the first time you need it.</p>
       ${button(branding.appWebUrl, 'Open ' + branding.appName)}
       ${originNotice(data.origin, branding, 'registration')}`,
    ),
    text:
      `Welcome, ${data.fullName}.\n\nYour ${branding.appName} account is ready.\n${branding.appWebUrl}` +
      textOrigin(data.origin, 'registration'),
  };
}

/**
 * To the owner of an address someone tried to sign up with: the sign-up
 * itself answered as if it worked, so this is the only place it's said.
 */
function signUpAttempt(
  data: Data<EmailTemplateName.SIGN_UP_ATTEMPT>,
  branding: TemplateBranding,
): RenderedEmail {
  const signIn = `${branding.appWebUrl}${WEB_ROUTES.login}`;
  const reset = `${branding.appWebUrl}${WEB_ROUTES.forgotPassword}`;
  // At the cap, why the address can't hold another account.
  const holds = data.atAccountCap
    ? `It already has ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS} accounts with a password, the most one address can have, so no new account was made.`
    : 'It already has one, so no new account was made.';

  return {
    subject: `Someone tried to sign up with your ${branding.appName} address`,
    html: layout(
      branding,
      'You already have an account',
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)}, someone tried to create a ${branding.appName} account with this email address. ${holds}</p>
       <p style="margin:0;">If it was you, sign in instead, or reset your password if you've forgotten it.</p>
       ${button(signIn, 'Sign in')}
       ${button(reset, 'Reset your password')}
       ${originNotice(data.origin, branding, 'sign-up attempt')}`,
    ),
    text:
      `Hi ${data.fullName}, someone tried to create a ${branding.appName} account with this email address. ${holds}\n\n` +
      `Sign in: ${signIn}\nReset your password: ${reset}` +
      textOrigin(data.origin, 'sign-up attempt'),
  };
}

function emailVerification(
  data: Data<EmailTemplateName.EMAIL_VERIFICATION>,
  branding: TemplateBranding,
): RenderedEmail {
  return {
    subject: `Your ${branding.appName} verification code`,
    html: layout(
      branding,
      'Verify your email address',
      `<p style="margin:0 0 4px;">Hi ${esc(data.fullName)}, enter this code to confirm your email address:</p>
       ${codeBlock(data.code)}
       <p style="margin:0;color:#6b7280;font-size:13px;">It expires in ${data.expiresInMinutes} minutes. If you did not request it, you can ignore this email.</p>`,
    ),
    text: `Hi ${data.fullName}, your ${branding.appName} verification code is ${data.code}. It expires in ${data.expiresInMinutes} minutes.`,
  };
}

function passwordReset(
  data: Data<EmailTemplateName.PASSWORD_RESET>,
  branding: TemplateBranding,
): RenderedEmail {
  // One address may hold accounts in several tenants, so this is a LIST. A
  // single-tenant user gets one entry and the message reads exactly as before;
  // the alternative — one email per account — arrives as near-identical
  // messages the recipient cannot tell apart.
  const multi = data.links.length > 1;

  const linksHtml = data.links
    .map((link) =>
      multi
        ? `<p style="margin:18px 0 6px;font-weight:600;">${esc(link.organizationName)}</p>${button(link.url, 'Choose a new password')}`
        : button(link.url, 'Choose a new password'),
    )
    .join('');

  const intro = multi
    ? `Hi ${esc(data.fullName)}, this address is used by ${data.links.length} workspaces. Choose the one you want to reset — each link works once and expires in ${data.expiresInMinutes} minutes.`
    : `Hi ${esc(data.fullName)}, use the link below to choose a new password. It expires in ${data.expiresInMinutes} minutes and can be used once.`;

  return {
    subject: `Reset your ${branding.appName} password`,
    html: layout(
      branding,
      'Reset your password',
      `<p style="margin:0 0 4px;">${intro}</p>
       ${linksHtml}
       ${originNotice(data.origin, branding, 'password reset request')}`,
    ),
    text:
      `Hi ${data.fullName}, reset your ${branding.appName} password:\n` +
      data.links
        .map((link) => `${link.organizationName}: ${link.url}`)
        .join('\n') +
      `\n\nEach link expires in ${data.expiresInMinutes} minutes and is single use.` +
      textOrigin(data.origin, 'password reset request'),
  };
}

/**
 * To a new organization's first admin, who has no password yet: the link sets
 * one through the reset page, then they sign in.
 */
function organizationCreated(
  data: Data<EmailTemplateName.ORGANIZATION_CREATED>,
  branding: TemplateBranding,
): RenderedEmail {
  const days = `${data.expiresInDays} ${data.expiresInDays === 1 ? 'day' : 'days'}`;
  return {
    subject: `${data.organizationName} is ready on ${branding.appName}`,
    html: layout(
      branding,
      `Welcome to ${esc(data.organizationName)}`,
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)}, ${esc(branding.appName)} created <strong>${esc(data.organizationName)}</strong> for you. Set your password to sign in.</p>
       ${button(data.setPasswordUrl, 'Set your password')}
       <p style="margin:16px 0 0;color:#6b7280;font-size:13px;">This link works once and expires in ${days}. After that, use "Forgot password" on the sign-in page.</p>`,
    ),
    text:
      `Hi ${data.fullName}, ${branding.appName} created ${data.organizationName} for you. Set your password to sign in:\n` +
      `${data.setPasswordUrl}\n\nThis link works once and expires in ${days}.`,
  };
}

function invitation(
  data: Data<EmailTemplateName.INVITATION>,
  branding: TemplateBranding,
): RenderedEmail {
  // Auth sends the moment; the invitee has no account yet, so no zone is
  // known: it is written in UTC and says so.
  const expires = `${dateTimeText(data.expiresAt, 'UTC')} UTC`;
  const roles = data.roleNames.length
    ? ` as ${data.roleNames.map(esc).join(', ')}`
    : '';

  return {
    subject: `${data.inviterName} invited you to ${data.organizationName} on ${branding.appName}`,
    html: layout(
      branding,
      `Join ${esc(data.organizationName)}`,
      // The inviter's name leads, deliberately: an invitation from an
      // unfamiliar domain is indistinguishable from phishing without it.
      `<p style="margin:0 0 12px;"><strong>${esc(data.inviterName)}</strong> has invited you to join
       <strong>${esc(data.organizationName)}</strong> on ${esc(branding.appName)}${roles}.</p>
       <p style="margin:0;">Accepting creates your account and signs you in — there is no separate registration step.</p>
       ${button(data.acceptUrl, 'Accept invitation')}
       <p style="margin:16px 0 0;color:#6b7280;font-size:13px;">This invitation expires on ${esc(expires)}. If you were not expecting it, you can ignore this email — nothing happens until you accept.</p>`,
    ),
    text:
      `${data.inviterName} invited you to join ${data.organizationName} on ${branding.appName}${roles}.\n` +
      `${data.acceptUrl}\n\nExpires ${expires}.`,
  };
}

function passwordChanged(
  data: Data<EmailTemplateName.PASSWORD_CHANGED>,
  branding: TemplateBranding,
): RenderedEmail {
  return {
    subject: `Your ${branding.appName} password was changed`,
    html: layout(
      branding,
      'Your password was changed',
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)}, your password has been updated.</p>
       <p style="margin:0;">For your safety we signed you out of <strong>${data.revokedSessionCount}</strong> device(s). You will need to sign in again.</p>
       ${originNotice(data.origin, branding, 'password change')}`,
    ),
    text:
      `Hi ${data.fullName}, your ${branding.appName} password was changed and ${data.revokedSessionCount} device(s) were signed out.` +
      textOrigin(data.origin, 'password change'),
  };
}

function securityAlert(
  data: Data<EmailTemplateName.SECURITY_ALERT>,
  branding: TemplateBranding,
): RenderedEmail {
  return {
    subject: `${branding.appName} security alert: ${data.headline}`,
    html: layout(
      branding,
      data.headline,
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)},</p>
       <p style="margin:0;">${esc(data.detail)}</p>
       ${originNotice(data.origin, branding, 'action')}`,
    ),
    text:
      `Hi ${data.fullName}, ${data.detail}` + textOrigin(data.origin, 'action'),
  };
}

/**
 * The one-time reply to mail this system refused.
 *
 * **Says what to do, and does not say why in detail.** "Your address is not
 * permitted in this workspace" tells an outsider which tenants exist and who
 * belongs to them; "we could not accept this message, please use the portal"
 * tells the actual sender everything they can act on. The difference is an
 * enumeration oracle at a public address.
 */
function inboundRejected(
  data: Data<EmailTemplateName.INBOUND_REJECTED>,
  branding: TemplateBranding,
): RenderedEmail {
  const headline = 'We could not accept your email';
  const body =
    'Your message did not reach our support team. Please open a request ' +
    'through the portal instead, and we will pick it up from there.';

  return {
    subject: `${branding.appName}: ${headline}`,
    html: layout(
      branding,
      headline,
      `<p style="margin:0 0 12px;">${esc(body)}</p>
       <p style="margin:0;"><a href="${esc(data.portalUrl)}">${esc(data.portalUrl)}</a></p>`,
    ),
    text: `${headline}\n\n${body}\n\n${data.portalUrl}`,
  };
}

/**
 * A threshold crossing — an AI budget, or a seat, storage or document count.
 *
 * **One renderer for both templates, because sameness is the intent.** A tenant
 * who gets both should not have to learn two layouts for one idea, and the
 * sentence that matters sits in the same place in each. Written twice, an edit
 * to one was an edit only one of them got.
 *
 * Deliberately plain — the value is entirely in `detail`, which the producer
 * writes to say what happens at 100% rather than merely which percentage was
 * crossed. Decorating it would bury the one sentence that makes it actionable.
 * What each `detail` should say is on the contract, per template.
 *
 * Takes the fields rather than the command, so the day one of them grows a
 * field of its own this becomes two functions with a visible diff.
 */
function thresholdAlert(
  data: Data<EmailTemplateName.QUOTA_ALERT | EmailTemplateName.LIMIT_ALERT>,
  branding: TemplateBranding,
): RenderedEmail {
  return {
    subject: `${branding.appName}: ${data.headline}`,
    html: layout(
      branding,
      data.headline,
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)},</p>
       <p style="margin:0;">${esc(data.detail)}</p>`,
    ),
    text: `${data.headline}\n\nHi ${data.fullName},\n\n${data.detail}`,
  };
}

/**
 * A payment Stripe could not take.
 *
 * **The subject line carries the deadline, not the failure.** "A payment
 * problem" is a message people archive; a date is one they act on. `reason`
 * comes from Stripe and is escaped like any other untrusted string — it is
 * shown because "your card was declined" and "your card expired" need different
 * things done about them.
 */
function paymentFailed(
  data: Data<EmailTemplateName.PAYMENT_FAILED>,
  branding: TemplateBranding,
): RenderedEmail {
  const headline = data.nextAttempt
    ? `Payment failed — we will retry on ${data.nextAttempt}`
    : 'Payment failed — this was the final attempt';

  const detail = data.nextAttempt
    ? `We could not take payment for your ${branding.appName} subscription. Stripe will try again on ${data.nextAttempt}. Updating your payment method before then avoids any interruption.`
    : `We could not take payment for your ${branding.appName} subscription, and this was the final attempt. Your workspace may be suspended until a working payment method is added.`;

  return {
    subject: `${branding.appName}: ${headline}`,
    html: layout(
      branding,
      headline,
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)},</p>
       <p style="margin:0 0 12px;">${esc(detail)}</p>
       <p style="margin:0;color:#666;">Reason given by our payment provider: ${esc(data.reason)}</p>`,
    ),
    text: `${headline}\n\nHi ${data.fullName},\n\n${detail}\n\nReason: ${data.reason}`,
  };
}

/**
 * Entitlements changed — a subscription, or a plan edit applied to every
 * subscriber at once.
 *
 * **"Your plan was updated", never "you upgraded".** One apply notifies every
 * tenant on the plan, and most of them did nothing: wording that implies they
 * acted turns a routine notice into a support ticket.
 */
function planChanged(
  data: Data<EmailTemplateName.PLAN_CHANGED>,
  branding: TemplateBranding,
): RenderedEmail {
  const headline = 'Your plan was updated';

  return {
    subject: `${branding.appName}: ${headline}`,
    html: layout(
      branding,
      headline,
      `<p style="margin:0 0 12px;">Hi ${esc(data.fullName)},</p>
       <p style="margin:0 0 12px;">Your workspace is now on <strong>${esc(data.planName)}</strong>.</p>
       <p style="margin:0;">${esc(data.summary)}</p>`,
    ),
    text: `${headline}\n\nHi ${data.fullName},\n\nYour workspace is now on ${data.planName}.\n\n${data.summary}`,
  };
}
