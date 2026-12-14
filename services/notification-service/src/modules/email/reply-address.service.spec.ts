import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ClientGrpc } from '@nestjs/microservices';
import { GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
import { NEVER, of } from 'rxjs';
import {
  buildInboundAddress,
  buildTicketReplyToken,
} from '@synapsedesk/nest-common';
import { ReplyAddressService } from './reply-address.service';

describe('ReplyAddressService', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('**a stalled auth-service gives up at the deadline**, so the email still goes out without a Reply-To', async () => {
    jest.useFakeTimers();
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const authClient = {
      getService: () => ({ getInboundToken: () => NEVER }),
    } as unknown as ClientGrpc;
    const service = new ReplyAddressService(
      authClient,
      {} as unknown as ConfigService,
    );

    const address = service.forTicket('org-1', 7);
    await jest.advanceTimersByTimeAsync(GRPC_DEADLINE_MS);

    await expect(address).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('org-1'));
  });

  describe('an answer from auth', () => {
    const config = {
      getOrThrow: (key: string) =>
        ({
          INBOUND_EMAIL_SECRET: 's3cret',
          INBOUND_EMAIL_DOMAIN: 'in.example.test',
        })[key],
    } as unknown as ConfigService;
    const service = (inboundToken: string) => {
      const getInboundToken = jest.fn(() => of({ inboundToken }));
      return {
        getInboundToken,
        reply: new ReplyAddressService(
          { getService: () => ({ getInboundToken }) } as unknown as ClientGrpc,
          config,
        ),
      };
    };

    it('**builds the ticket’s reply address from the tenant’s token**, asking for its tenant', async () => {
      const { reply, getInboundToken } = service('acme7');

      await expect(reply.forTicket('o1', 42)).resolves.toBe(
        buildInboundAddress(
          'in.example.test',
          'acme7',
          buildTicketReplyToken('o1', 42, 's3cret'),
        ),
      );
      expect(getInboundToken).toHaveBeenCalledWith(
        { organizationId: 'o1' },
        expect.anything(),
      );
    });

    it('**offers no address to a tenant without inbound email**', async () => {
      await expect(
        service('').reply.forTicket('o1', 42),
      ).resolves.toBeUndefined();
    });
  });
});
