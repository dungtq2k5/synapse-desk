import type { Request } from 'express';
import { RequestContextService } from './request.context';

const request = (user: unknown, userAgent = 'agent/1'): Request =>
  ({
    user,
    headers: {},
    socket: { remoteAddress: '10.0.0.7' },
    get: (name: string) => (name === 'user-agent' ? userAgent : undefined),
  }) as unknown as Request;

const full = {
  sub: 'user-1',
  organizationId: 'org-1',
  isSuperAdmin: true,
  departmentIds: ['dept-1'],
  permissionCodes: ['ticket.read'],
  isEmailVerified: true,
};

describe('the request context built from a request', () => {
  it('carries every field of a full payload, the peer address and the user agent', () => {
    expect(RequestContextService.fromRequest(request(full))).toEqual({
      ...full,
      ip: '10.0.0.7',
      userAgent: 'agent/1',
    });
  });

  it('fills the empty values a payload leaves null', () => {
    const context = RequestContextService.fromRequest(
      request(
        {
          ...full,
          sub: null,
          isSuperAdmin: null,
          departmentIds: null,
          permissionCodes: null,
        },
        '',
      ),
    );
    expect(context).toMatchObject({
      sub: '',
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      userAgent: '',
    });
  });

  it.each([
    ['no payload', undefined],
    ['a 2FA challenge', { ...full, is2faPending: true }],
  ])('has none for %s', (_label, user) => {
    expect(RequestContextService.fromRequest(request(user))).toBeNull();
  });
});
