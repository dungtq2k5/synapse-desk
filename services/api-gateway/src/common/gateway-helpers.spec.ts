import {
  BadGatewayException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { OrgAccess, OrgStatus } from '@synapsedesk/contracts';
import { requiredEnum } from './grpc/required-enum';
import { toPaginationMetaDataResponseDto } from './mappers/pagination.mapper';
import { organizationRefusal } from './organization-status/organization-refusal';
import { wsRefusal } from './filters/ws-refusal';
import { requestOf } from './utils/execution-request.util';

afterEach(() => jest.restoreAllMocks());

describe('the pagination meta', () => {
  it('**carries every count**, and refuses a page answered without meta', () => {
    const meta = {
      totalItems: 41,
      itemCount: 20,
      itemsPerPage: 20,
      totalPages: 3,
      currentPage: 2,
    };

    expect(toPaginationMetaDataResponseDto(meta as never)).toEqual(meta);
    expect(() => toPaginationMetaDataResponseDto(undefined)).toThrow(
      'Received a paginated response without meta',
    );
  });
});

describe('a required enum from a service', () => {
  it('**maps a known value**, and a missing one is a 502 naming the field and what came, logged', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const fromProto = (value: number) => (value === 1 ? 'OPEN' : null);

    expect(requiredEnum('ticket.status', 1, fromProto)).toBe('OPEN');
    expect(() => requiredEnum('ticket.status', 0, fromProto)).toThrow(
      new BadGatewayException(
        'A service sent 0 for ticket.status, which always has a value',
      ),
    );
    expect(() =>
      requiredEnum('ticket.status', undefined as never, fromProto),
    ).toThrow(
      'A service sent nothing for ticket.status, which always has a value',
    );
    expect(error).toHaveBeenCalledWith(
      'A service sent 0 for ticket.status, which always has a value',
    );
  });
});

describe('a required enum’s log', () => {
  it('is written under RequiredEnum', () => {
    const contexts: unknown[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation(function (this: {
      context?: string;
    }) {
      contexts.push(this.context);
    });

    expect(() => requiredEnum('ticket.status', 0, () => null)).toThrow();
    expect(contexts).toEqual(['RequiredEnum']);
  });
});

describe('an organization’s refusal', () => {
  const state = (status: OrgStatus, deleted = false) =>
    ({ status, deleted }) as never;
  const refused = (status: OrgStatus, kind: OrgAccess) =>
    organizationRefusal(state(status), kind);

  it('**allows what its status allows**', () => {
    expect(refused(OrgStatus.ACTIVE, OrgAccess.WRITE)).toBeNull();
    expect(refused(OrgStatus.SUSPENDED_PAST_DUE, OrgAccess.READ)).toBeNull();
    expect(refused(OrgStatus.FROZEN, OrgAccess.AUTH)).toBeNull();
  });

  it.each([
    [
      OrgStatus.SUSPENDED_PAST_DUE,
      OrgAccess.WRITE,
      'This workspace is suspended for non-payment. It is read-only until billing is settled.',
    ],
    [
      OrgStatus.FROZEN,
      OrgAccess.READ,
      'This workspace is frozen. Contact support to restore access.',
    ],
  ])(
    '**refuses %s %s, saying why, with the status in the details**',
    (status, kind, message) => {
      const refusal = refused(status, kind);

      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal?.message).toBe(message);
      expect((refusal as unknown as { details: unknown }).details).toEqual({
        organizationStatus: status,
      });
    },
  );

  it('**a closed workspace is refused for anything**, saying so', () => {
    const refusal = organizationRefusal(
      state(OrgStatus.ACTIVE, true),
      OrgAccess.AUTH,
    );

    expect(refusal?.message).toBe(
      'This workspace has been closed. Contact support if this is unexpected.',
    );
  });

  it('an unknown status allows nothing, in general words', () => {
    expect(
      organizationRefusal(state('ARCHIVED' as OrgStatus), OrgAccess.AUTH)
        ?.message,
    ).toBe('This workspace cannot perform that action in its current state.');
  });
});

describe('a socket refusal', () => {
  const at = {
    path: '/realtime',
    isProduction: true,
    context: 'a socket event',
  };

  it('**a WsException is a 400 with its own words**', () => {
    expect(wsRefusal(new WsException('Join a room first'), at)).toEqual({
      success: false,
      statusCode: 400,
      path: '/realtime',
      timestamp: expect.any(String),
      error: 'Join a room first!',
    });
  });

  it('**anything else is made client-safe**, keeping its details', () => {
    const refusal = wsRefusal(
      Object.assign(new ForbiddenException('No'), { details: { why: 'x' } }),
      at,
    );

    expect(refusal).toMatchObject({
      success: false,
      statusCode: 403,
      path: '/realtime',
      details: { why: 'x' },
    });
    expect('details' in wsRefusal(new ForbiddenException('No'), at)).toBe(
      false,
    );
  });
});

describe('the request behind a context', () => {
  it('**reads it from GraphQL’s context or from HTTP**', () => {
    const http = { method: 'GET' };
    const httpContext = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => http }),
    };

    expect(requestOf(httpContext as never)).toBe(http);

    const gql = { method: 'POST' };
    const gqlContext = {
      getType: () => 'graphql',
      getArgs: () => [{}, {}, { req: gql }, {}],
      getHandler: () => null,
      getClass: () => null,
    };
    expect(requestOf(gqlContext as never)).toBe(gql);
  });
});
