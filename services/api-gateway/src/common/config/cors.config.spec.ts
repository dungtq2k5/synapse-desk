import { CORS_EXPOSED_HEADERS } from './cors.config';
import { THROTTLER_TIERS } from './throttler.config';

describe('CORS_EXPOSED_HEADERS', () => {
  it.each(THROTTLER_TIERS)(
    'lets the browser read every header the %s tier writes',
    (tier) => {
      expect(CORS_EXPOSED_HEADERS).toEqual(
        expect.arrayContaining([
          `X-RateLimit-Limit-${tier}`,
          `X-RateLimit-Remaining-${tier}`,
          `X-RateLimit-Reset-${tier}`,
          `Retry-After-${tier}`,
        ]),
      );
    },
  );
});
