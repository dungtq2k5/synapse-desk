/**
 * @file Start what every row shares: this run's Redis and NATS, and the fake
 * Resend every launched gateway sends to.
 *
 * The gateway itself is NOT started here. A row may need its own environment
 * (a different `CORS`, a peer pointed somewhere else), so `startGateway` is
 * called per suite; what is shared is the infrastructure behind it.
 */

// Relative: Jest loads a global setup without the config's moduleNameMapper.
import { startFakeResend } from '../../../packages/testing/src/fake-resend';
import { refuseRealProviders } from '../../../packages/testing/src/real-providers';
import { GATEWAY_ENV } from './gateway';
import { startInfra } from './infra';
import { createRunState } from './run-state';

export default async function globalSetup(): Promise<void> {
  // Every gateway this run launches sends to Resend here, unless a suite hands
  // it its own vendor: a fetch no row programmed never reaches Resend's API.
  const resend = await startFakeResend();
  process.env.RESEND_BASE_URL = resend.url;
  (globalThis as { fakeResend?: typeof resend }).fakeResend = resend;
  // What every launched gateway inherits: refused, naming the variable, when it
  // would reach a real provider.
  refuseRealProviders({ ...process.env, ...GATEWAY_ENV });

  const infra = startInfra();

  createRunState({
    containers: infra.containers,
    redisUrl: infra.redisUrl,
    natsUrl: infra.natsUrl,
  });
}
