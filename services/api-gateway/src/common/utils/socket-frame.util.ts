import type { ExecutionContext } from '@nestjs/common';

/**
 * Whether the call is a WebSocket frame rather than an HTTP or GraphQL
 * request.
 *
 * Nest runs the app's global guards, pipes and interceptors on gateway
 * handlers too. Ours are written for HTTP: the throttler, the response
 * envelope, the request log and the organization-status gate read an Express
 * request that a frame doesn't have. Each passes a frame straight through;
 * the realtime gateway does its own rate limiting, validation and acks (see
 * `realtime.gateway.ts`).
 *
 * @example if (isSocketFrame(context)) return next.handle();
 */
export function isSocketFrame(context: ExecutionContext): boolean {
  return context.getType() === 'ws';
}
