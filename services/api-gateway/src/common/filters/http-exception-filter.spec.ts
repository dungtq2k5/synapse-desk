import { ForbiddenException, Logger } from '@nestjs/common';
import { withDetails } from './client-safe-message';
import { AllHttpExceptionFilter } from './all-http-exception.filter';
import { RequestContextService } from '../contexts/request.context';

const httpHost = () => {
  const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  const request = { method: 'POST', originalUrl: '/api/v1/tickets' };
  const host = {
    getType: () => 'http',
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  };
  return { host: host as never, response };
};

describe('AllHttpExceptionFilter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('**answers the envelope with the client-safe status and message, and the request path**', () => {
    const { host, response } = httpHost();

    new AllHttpExceptionFilter(true).catch(
      withDetails(new ForbiddenException('No'), { why: 'x' }),
      host,
    );

    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.json).toHaveBeenCalledWith({
      success: false,
      statusCode: 403,
      path: '/api/v1/tickets',
      timestamp: expect.any(String),
      error: 'No!',
      details: { why: 'x' },
    });
    expect(response.setHeader).not.toHaveBeenCalled();
  });

  it('**an envelope without details has no details key**', () => {
    const { host, response } = httpHost();

    new AllHttpExceptionFilter(true).catch(new ForbiddenException('No'), host);

    expect(Object.keys(response.json.mock.calls[0][0] as object)).not.toContain(
      'details',
    );
  });

  it('**a wait the error carries is sent as Retry-After**', () => {
    const { host, response } = httpHost();
    const throttled = Object.assign(new Error('x'), {
      code: 8,
      details: '[http:429;retry-after=30] Slow down',
    });

    new AllHttpExceptionFilter(true).catch(throttled, host);

    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '30');
    expect(response.status).toHaveBeenCalledWith(429);
  });

  it('**an unhandled error is a 500 logged with the method and path**', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const { host, response } = httpHost();

    new AllHttpExceptionFilter(true).catch(new Error('boom'), host);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Internal server error!' }),
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('POST /api/v1/tickets'),
      expect.anything(),
    );
  });

  it('**in GraphQL a thrown value that is not an Error is rethrown as it is**', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const host = { getType: () => 'graphql' } as never;

    expect(() =>
      new AllHttpExceptionFilter(true).catch('a bare string', host),
    ).toThrow('a bare string');
  });

  it('**in GraphQL it rethrows the error with the client-safe message**', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const host = { getType: () => 'graphql' } as never;
    const thrown = new Error('secret internals');

    expect(() => new AllHttpExceptionFilter(true).catch(thrown, host)).toThrow(
      thrown,
    );
    expect(thrown.message).toBe('Internal server error!');
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('a GraphQL operation'),
      expect.anything(),
    );
  });
});

describe('the request context', () => {
  const request = (user: unknown, agent?: string) =>
    ({
      user,
      ip: '10.0.0.1',
      socket: { remoteAddress: '10.0.0.1' },
      headers: {},
      get: () => agent,
    }) as never;
  const jwt = {
    sub: 'u-1',
    organizationId: 'org-1',
    isSuperAdmin: true,
    departmentIds: ['d-1'],
    permissionCodes: ['x'],
    isEmailVerified: true,
  };

  it('**is built from a full JWT, with the client and agent**', () => {
    expect(RequestContextService.fromRequest(request(jwt, 'jest/1'))).toEqual({
      ...jwt,
      ip: expect.any(String),
      userAgent: 'jest/1',
    });
  });

  it('**there is none for no token, or a token mid-two-step**', () => {
    expect(RequestContextService.fromRequest(request(undefined))).toBeNull();
    expect(
      RequestContextService.fromRequest(
        request({ ...jwt, is2faPending: true }),
      ),
    ).toBeNull();
  });

  it('missing claims read as empty, and no agent as empty', () => {
    expect(
      RequestContextService.fromRequest(
        request({
          ...jwt,
          sub: '',
          isSuperAdmin: undefined,
          departmentIds: [],
          permissionCodes: [],
        }),
      ),
    ).toMatchObject({
      sub: '',
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      userAgent: '',
    });
  });
});
