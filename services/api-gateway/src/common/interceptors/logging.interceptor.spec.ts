import { Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { LoggingInterceptor } from './logging.interceptor';

const http = (user?: { sub: string }) =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ method: 'GET', url: '/api/v1/tickets', user }),
      getResponse: () => ({ statusCode: 201 }),
    }),
  }) as never;

const graphql = (user?: { sub: string }) =>
  ({
    getType: () => 'graphql',
    getArgs: () => [
      {},
      {},
      { req: { user } },
      { parentType: { name: 'Query' }, fieldName: 'tickets' },
    ],
    getHandler: () => null,
    getClass: () => null,
  }) as never;

describe('LoggingInterceptor', () => {
  let debug: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(1042);
  });
  afterEach(() => jest.restoreAllMocks());

  const run = (
    interceptor: LoggingInterceptor,
    context: never,
    result = of('ok'),
  ) => lastValueFrom(interceptor.intercept(context, { handle: () => result }));

  it('**logs an HTTP call with method, path, status, time and caller**', async () => {
    await run(new LoggingInterceptor(false), http({ sub: 'u-1' }));

    expect(debug).toHaveBeenCalledWith(
      'HTTP GET /api/v1/tickets [201] 42ms (user: u-1)',
    );
  });

  it('**logs a GraphQL field by type and name, with no status**', async () => {
    await run(new LoggingInterceptor(), graphql({ sub: 'u-2' }));

    expect(debug).toHaveBeenCalledWith(
      'GraphQL Query.tickets 42ms (user: u-2)',
    );
  });

  it('**an unauthenticated caller is anonymous**, on both transports', async () => {
    await run(new LoggingInterceptor(false), http());
    await run(new LoggingInterceptor(false), graphql());

    expect(debug).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('(user: anonymous)'),
    );
    expect(debug).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('(user: anonymous)'),
    );
  });

  it('**production logs no success line, but every failure, with its error**', async () => {
    const interceptor = new LoggingInterceptor(true);

    await run(interceptor, http({ sub: 'u-1' }));
    expect(debug).not.toHaveBeenCalled();

    await expect(
      run(
        interceptor,
        http({ sub: 'u-1' }),
        throwError(() => new Error('boom')),
      ),
    ).rejects.toThrow('boom');
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /^HTTP GET \/api\/v1\/tickets \[ERROR\] \d+ms \(user: u-1\): boom!$/,
      ),
    );
  });

  it('**a socket frame is passed through unlogged**', async () => {
    const ws = { getType: () => 'ws' } as never;

    await expect(run(new LoggingInterceptor(false), ws)).resolves.toBe('ok');
    expect(debug).not.toHaveBeenCalled();
  });
});
