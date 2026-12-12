import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { StripeService } from './stripe.service';

const build = (env: Record<string, string | undefined>) => {
  const service = new StripeService(new ConfigService(env));
  service.onModuleInit();
  return service;
};
const UNCONFIGURED = {
  code: status.UNAVAILABLE,
  message: '[http:503] Billing is not configured on this deployment',
};
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { getError: () => unknown }).getError();
  }
  throw new Error('expected a refusal');
};

describe('StripeService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('**without a key it is unconfigured, says so, and the API is refused as 503**', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const service = build({});

    expect(service.isConfigured).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('STRIPE_SECRET_KEY is unset'),
    );
    expect(refusal(() => service.api)).toEqual(UNCONFIGURED);
  });

  it('**without a webhook secret, a webhook is refused as 503 before reading it**', () => {
    const service = build({ STRIPE_SECRET_KEY: 'sk_test_x' });

    expect(service.isConfigured).toBe(true);
    expect(
      refusal(() => service.constructEvent(Buffer.from('{}'), 'sig')),
    ).toEqual(UNCONFIGURED);
  });

  it('**reads a correctly signed webhook, and refuses a wrongly signed one, warned**', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const service = build({
      STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
    });
    const payload = JSON.stringify({
      id: 'evt_1',
      object: 'event',
      type: 'invoice.paid',
    });
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: 'whsec_test',
    });

    expect(
      service.constructEvent(Buffer.from(payload), signature),
    ).toMatchObject({ id: 'evt_1' });
    expect(
      refusal(() => service.constructEvent(Buffer.from(payload), 't=1,v1=bad')),
    ).toEqual({
      code: status.INVALID_ARGUMENT,
      message: 'Stripe signature verification failed',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Rejected a Stripe webhook with an invalid signature',
      ),
    );
  });

  it('**talks to the configured API host**, defaulting the port by scheme', () => {
    const field = (env: Record<string, string>, key: string) =>
      (
        build({ STRIPE_SECRET_KEY: 'sk_test_x', ...env }).api as unknown as {
          getApiField: (k: string) => unknown;
        }
      ).getApiField(key);

    expect(
      field({ STRIPE_API_BASE_URL: 'http://stripe-mock:12111' }, 'host'),
    ).toBe('stripe-mock');
    expect(
      field({ STRIPE_API_BASE_URL: 'http://stripe-mock:12111' }, 'port'),
    ).toBe(12111);
    expect(
      field({ STRIPE_API_BASE_URL: 'http://stripe-mock:12111' }, 'protocol'),
    ).toBe('http');
    expect(field({ STRIPE_API_BASE_URL: 'https://stripe.test' }, 'port')).toBe(
      443,
    );
    expect(
      field({ STRIPE_API_BASE_URL: 'https://stripe.test' }, 'protocol'),
    ).toBe('https');
    expect(field({ STRIPE_API_BASE_URL: 'http://stripe.test' }, 'port')).toBe(
      80,
    );
    expect(field({}, 'host')).toBe('api.stripe.com');
  });
});
