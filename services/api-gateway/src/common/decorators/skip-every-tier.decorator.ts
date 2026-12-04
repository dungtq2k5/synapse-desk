import { SkipThrottle } from '@nestjs/throttler';
import { THROTTLER_TIERS } from '../config/throttler.config';

/**
 * Takes a controller or route out of every throttler tier.
 *
 * **Not `@SkipThrottle()` bare,** which skips only a tier named `default`,
 * and this gateway has none: its tiers are named (`THROTTLER_TIERS`), so a
 * bare `@SkipThrottle()` skips nothing. Pair it with
 * `@ApiFilterErrors(..., { throttled: false })`, as `openapi.e2e-spec.ts`
 * asserts.
 */
export const SkipEveryTier = () =>
  SkipThrottle(Object.fromEntries(THROTTLER_TIERS.map((tier) => [tier, true])));
