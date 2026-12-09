import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ClientGrpc } from '@nestjs/microservices';
import { GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
import { NEVER } from 'rxjs';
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
});
