import { SetMetadata } from '@nestjs/common';

export const IS_AUTH_ROUTE_KEY = 'isAuthRoute';

/**
 * Marks a controller or handler as security-sensitive, so
 * `SmartThrottlerGuard` evaluates the strict `authTier` for it and skips the
 * loose general tiers.
 *
 * Class-level covers every handler in the controller; method-level marks just
 * that one. Prefer class-level on auth controllers — a route added later is
 * then protected by default, whereas a per-method list is one forgotten
 * decorator away from an unlimited login endpoint.
 *
 * The decorator alone enforces nothing: it sets metadata that the guard reads,
 * and the guard is registered globally in AppModule.
 */
export const AuthThrottle = () => SetMetadata(IS_AUTH_ROUTE_KEY, true);

export const IS_REFRESH_ROUTE_KEY = 'isRefreshRoute';

/**
 * Marks the refresh route: `SmartThrottlerGuard` keys its auth tier by the
 * SESSION (a SHA-256 of the refresh cookie) rather than by the address, and
 * adds the per-IP ceiling (`REFRESH_IP_TIER`). Behind one office NAT every
 * person's refresh would otherwise share one address's budget, and each 429
 * signs someone out.
 */
export const RefreshThrottle = () => SetMetadata(IS_REFRESH_ROUTE_KEY, true);
