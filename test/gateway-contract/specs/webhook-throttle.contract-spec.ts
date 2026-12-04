/**
 * @file The inbound webhooks are never rate-limited.
 *
 * A burst is Stripe or Resend doing its job: a retry storm after an outage.
 * Throttled, a dropped Stripe retry is an entitlement that never lands, and a
 * dropped Resend delivery is a customer's mail lost. Both routes document no
 * 429; these rows hold that they never answer one.
 *
 * **Its own gateway, with a short tier of 3 a second**: `gateway.env` sets
 * every limit to 10 000, which no burst in a test reaches. The control row,
 * `/version` under the same limit, proves the limit is live.
 */

import { API, Session } from '../utils/client';
import { type Gateway, startGateway } from '../utils/gateway';
import { type Peers, startPeers } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';

describe('the inbound webhooks under a burst', () => {
  const SHORT_LIMIT = 3;
  const BURST = 8;

  let gateway: Gateway;
  let peers: Peers;

  /** `BURST` posts at once; the statuses they got. */
  const burst = (path: string, headers: Record<string, string>) =>
    Promise.all(
      Array.from({ length: BURST }, () =>
        fetch(`${gateway.baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: '{"id":"evt_1","type":"invoice.paid"}',
        }).then((response) => response.status),
      ),
    );

  /** Lets the short window (1 s) pass, so each row starts with a fresh one. */
  const nextWindow = () => new Promise((resolve) => setTimeout(resolve, 1_100));

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
      THROTTLER_SHORT_TTL: '1000',
      THROTTLER_SHORT_LIMIT: String(SHORT_LIMIT),
    });
  }, 90_000);

  afterAll(async () => {
    await gateway.stop();
    await peers.stop();
  });

  beforeEach(nextWindow);

  rowFor('Webhooks')(
    '**a burst past the short tier on the Stripe webhook is never answered 429**',
    async () => {
      peers.auth
        .on('BillingService/HandleStripeWebhook')
        .always({ status: 'applied' });

      const statuses = await burst(`${API}/webhooks/stripe`, {
        'stripe-signature': 't=1,v1=abc',
      });

      expect(statuses).toEqual(Array(BURST).fill(200));
    },
  );

  rowFor('Webhooks')(
    '**a burst past the short tier on the Resend inbound webhook is never answered 429**',
    async () => {
      // Unsigned, so each is refused on its signature: a 401 per request, and
      // the throttler, had it run, would have answered 429 first.
      const statuses = await burst(`${API}/webhooks/email/resend`, {});

      expect(statuses).toEqual(Array(BURST).fill(401));
    },
  );

  rowFor('Ops')(
    'and the same burst on a throttled route IS answered 429: the limit is live',
    async () => {
      const statuses = await Promise.all(
        Array.from({ length: BURST }, () =>
          new Session(gateway.baseUrl).get('/version').then((r) => r.status),
        ),
      );

      expect(statuses).toContain(429);
    },
  );
});
