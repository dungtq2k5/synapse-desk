import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { SmartThrottlerGuard } from '../guards/smart-throttler.guard';
import { LoggingInterceptor } from '../interceptors/logging.interceptor';
import { OrganizationStatusInterceptor } from '../interceptors/organization-status.interceptor';
import { TransformInterceptor } from '../interceptors/transform.interceptor';
import type { OrganizationStatusService } from '../organization-status/organization-status.service';

/**
 * Nest runs global enhancers on gateway handlers too. A frame has no Express
 * request: reading one threw in the throttler (which then failed open), and
 * the envelope would have wrapped the ack. Each passes the frame through
 * untouched, its ack included.
 */
describe('a socket frame through the HTTP enhancers', () => {
  const frame = {
    getType: () => 'ws',
    // Anything an enhancer reads past the type check fails the row loudly.
    switchToHttp: () => {
      throw new Error('read the HTTP request of a socket frame');
    },
  } as unknown as ExecutionContext;
  const ack = { ok: true, messageId: 'm-1' };
  const next: CallHandler = { handle: () => of(ack) };

  it('the throttler lets it through without metering it', async () => {
    const guard = Object.create(
      SmartThrottlerGuard.prototype,
    ) as SmartThrottlerGuard;

    await expect(guard.canActivate(frame)).resolves.toBe(true);
  });

  it.each([
    ['the envelope', () => new TransformInterceptor(new Reflector())],
    ['the request log', () => new LoggingInterceptor(false)],
    [
      'the organization-status gate',
      () =>
        new OrganizationStatusInterceptor(
          new Reflector(),
          {} as OrganizationStatusService,
        ),
    ],
  ])('%s returns the ack as the handler gave it', async (_, make) => {
    const handled = await make().intercept(frame, next);

    await expect(lastValueFrom(handled)).resolves.toBe(ack);
  });
});
