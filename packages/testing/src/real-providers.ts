/**
 * @file The third parties a test run must never reach, and the check that
 * refuses to start one that would.
 *
 * A test run's environment is its tracked `.env.test` plus a developer's
 * untracked `.env.test.local`, loaded first, and the shell's own variables. Any
 * of them can carry a real credential, and a suite holding one reaches the real
 * provider silently, so a run checks before it starts anything.
 */

/** What a run may reach besides what this machine serves. */
export type ProviderAllowance = {
  /** Gemini with a real key: the system stack's runs, by the user's decision. */
  gemini?: boolean;
  /**
   * The Firebase emulators are required even with no service-account path set:
   * the system stack's services always build their Firebase clients.
   */
  firebaseEmulatorsRequired?: boolean;
};

const isLocal = (value: string | undefined): boolean => {
  if (!value) return false;
  const host = value.includes('://')
    ? new URL(value).hostname
    : value.split(':')[0];
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
};

/**
 * Set at all. A placeholder is no exemption: with it the client is still built
 * and its request still leaves the machine, refused or not.
 */
const credential = (value: string | undefined): boolean => !!value?.trim();

/**
 * What in this environment would reach a real provider: one line each, naming
 * the variable, empty when nothing would.
 *
 * @example realProviders({ TWILIO_SID: 'AC123' }) // ['Twilio: TWILIO_SID set; there is no fake for Twilio.']
 */
export function realProviders(
  env: NodeJS.ProcessEnv = process.env,
  allow: ProviderAllowance = {},
): string[] {
  const found: string[] = [];

  const resendKeys = ['RESEND_API_KEY', 'RESEND_GATEWAY_API_KEY'].filter(
    (name) => credential(env[name]),
  );
  if (resendKeys.length > 0 && !isLocal(env.RESEND_BASE_URL)) {
    found.push(
      `Resend: ${resendKeys.join(' and ')} set, and RESEND_BASE_URL is ${env.RESEND_BASE_URL ? `not local (${env.RESEND_BASE_URL})` : "unset, so Resend's real API"}.`,
    );
  }
  if (credential(env.STRIPE_SECRET_KEY) && !isLocal(env.STRIPE_API_BASE_URL)) {
    found.push(
      `Stripe: STRIPE_SECRET_KEY set, and STRIPE_API_BASE_URL is ${env.STRIPE_API_BASE_URL ? `not local (${env.STRIPE_API_BASE_URL})` : "unset, so Stripe's real API"}.`,
    );
  }
  const twilio = ['TWILIO_SID', 'TWILIO_AUTH_TOKEN'].filter((name) =>
    credential(env[name]),
  );
  if (twilio.length > 0) {
    found.push(
      `Twilio: ${twilio.join(' and ')} set; there is no fake for Twilio.`,
    );
  }
  if (env.FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH?.trim()) {
    found.push(
      'Firebase Cloud Messaging: FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH set; there is no emulator for FCM.',
    );
  }
  if (!allow.gemini && credential(env.GEMINI_API_KEY)) {
    found.push('Gemini: GEMINI_API_KEY set.');
  }
  if (
    (allow.firebaseEmulatorsRequired || env.FIREBASE_SERVICE_ACCOUNT_PATH) &&
    !isLocal(env.FIREBASE_AUTH_EMULATOR_HOST)
  ) {
    found.push(
      'Firebase Auth: FIREBASE_AUTH_EMULATOR_HOST is not a local emulator, so the real project.',
    );
  }
  if (
    (allow.firebaseEmulatorsRequired ||
      env.FIREBASE_STORAGE_SERVICE_ACCOUNT_PATH) &&
    !isLocal(env.FIREBASE_STORAGE_EMULATOR_HOST)
  ) {
    found.push(
      'Firebase Storage: FIREBASE_STORAGE_EMULATOR_HOST is not a local emulator, so the real bucket.',
    );
  }
  return found;
}

/**
 * Throws, naming each variable, when this environment would reach a real
 * provider. Call before the run starts anything.
 *
 * @throws Error listing every provider {@link realProviders} found.
 */
export function refuseRealProviders(
  env: NodeJS.ProcessEnv = process.env,
  allow: ProviderAllowance = {},
): void {
  const real = realProviders(env, allow);
  if (real.length > 0) {
    throw new Error(
      `This test run would reach a real provider, so nothing was started (check .env.test.local and your shell):\n${real.map((line) => `  - ${line}`).join('\n')}`,
    );
  }
}
