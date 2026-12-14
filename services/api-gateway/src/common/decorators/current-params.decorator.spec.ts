import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { UNKNOWN_ORIGIN } from '@synapsedesk/contracts';
import { Current2faUser } from './current-2fa-user.decorator';
import { CurrentEnrollee } from './current-enrollee.decorator';
import { CurrentOrigin } from './current-origin.decorator';
import { CurrentUser } from './current-user.decorator';

/** The function a param decorator runs, read from the metadata Nest stores. */
const factoryOf = (decorator: (data?: unknown) => ParameterDecorator) => {
  class Host {
    handler(): void {}
  }
  decorator()(Host.prototype, 'handler', 0);
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    Host,
    'handler',
  ) as Record<string, { factory: (data: unknown, ctx: unknown) => unknown }>;
  return Object.values(args)[0].factory;
};

const httpContext = (request: object | undefined) =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
  }) as never;
const request = (user?: object, agent?: string) => ({
  user,
  headers: { 'x-forwarded-for': '203.0.113.9' },
  socket: { remoteAddress: '10.0.0.1' },
  get: (name: string) => (name === 'user-agent' ? agent : undefined),
});
const jwt = {
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: [],
  permissionCodes: [],
  isEmailVerified: true,
};

describe('CurrentUser', () => {
  const current = factoryOf(CurrentUser as never);

  it('**is the caller, or one field of it**', () => {
    expect(current(undefined, httpContext(request(jwt, 'jest/1')))).toEqual({
      ...jwt,
      ip: '203.0.113.9',
      userAgent: 'jest/1',
    });
    expect(current('organizationId', httpContext(request(jwt)))).toBe('org-1');
  });

  it('**without an authenticating guard it is a 500 that names the fix**', () => {
    for (const ctx of [httpContext(request()), httpContext(undefined)]) {
      expect(() => current(undefined, ctx)).toThrow(
        new InternalServerErrorException(
          '@CurrentUser was used on a handler with no authenticating guard. Add @UseGuards(JwtAuthGuard) — or, for a route mid-2FA-challenge, use @Current2faUser with Jwt2faGuard instead. In a resolver, the guard goes on the @Resolver class exactly as it goes on a controller.',
        ),
      );
    }
  });
});

describe('CurrentEnrollee', () => {
  const current = factoryOf(CurrentEnrollee);

  it('**is the enrolling user with where they called from**; no agent is empty', () => {
    expect(
      current(undefined, httpContext(request({ sub: 'u-1' }, 'jest/1'))),
    ).toEqual({ sub: 'u-1', ip: '203.0.113.9', userAgent: 'jest/1' });
    expect(
      current(undefined, httpContext(request({ sub: 'u-1' }))),
    ).toMatchObject({ userAgent: '' });
  });

  it('**no caller is a 401 that names the guard**', () => {
    expect(() => current(undefined, httpContext(request()))).toThrow(
      new UnauthorizedException(
        'No authenticated caller — is TwoFactorEnrollmentGuard applied to this route?',
      ),
    );
  });
});

describe('CurrentOrigin', () => {
  const current = factoryOf(CurrentOrigin);

  it('**is the client’s address and agent**, the forwarded address first', () => {
    expect(
      current(undefined, httpContext(request(undefined, 'jest/1'))),
    ).toEqual({ ip: '203.0.113.9', userAgent: 'jest/1' });
    expect(current(undefined, httpContext(request()))).toEqual({
      ip: '203.0.113.9',
      userAgent: '',
    });
  });

  it('no request is the unknown origin', () => {
    expect(current(undefined, httpContext(undefined))).toBe(UNKNOWN_ORIGIN);
  });
});

describe('Current2faUser', () => {
  const current = factoryOf(Current2faUser);

  it('**is the challenge payload**, and a missing guard is a 500 naming it', () => {
    const payload = { sub: 'u-1', is2faPending: true };

    expect(current(undefined, httpContext(request(payload)))).toBe(payload);
    expect(() => current(undefined, httpContext(request()))).toThrow(
      new InternalServerErrorException(
        '@Current2faUser was used on a route handler that is missing Jwt2faGuard',
      ),
    );
  });
});
