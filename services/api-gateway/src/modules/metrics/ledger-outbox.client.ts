import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { RequestOrigin } from '@synapsedesk/contracts';
import {
  LEDGER_OUTBOX_SERVICE_NAME,
  LedgerOutboxResponse,
  LedgerOutboxServiceClient,
  RAG_GRPC_CLIENT,
} from '@synapsedesk/grpc-proto';
import { BaseGrpcClient } from '../../common/grpc/base-grpc.client';

/** A scrape waits this long for rag-service before the gauges go absent. */
const OUTBOX_DEADLINE_MS = 2_000;

/**
 * rag-service's AI-spend outbox, read for `/metrics`: what waits for the
 * ledger, how long the oldest has waited, and how many the ledger refused.
 *
 * @example const { entries, oldestAgeSeconds, deadEntries } = await outbox.read(origin);
 */
@Injectable()
export class LedgerOutboxClient extends BaseGrpcClient implements OnModuleInit {
  protected readonly serviceName = 'rag-service';
  private outbox!: LedgerOutboxServiceClient;

  constructor(@Inject(RAG_GRPC_CLIENT) private readonly client: ClientGrpc) {
    super();
  }

  onModuleInit(): void {
    this.outbox = this.client.getService<LedgerOutboxServiceClient>(
      LEDGER_OUTBOX_SERVICE_NAME,
    );
  }

  read(origin: RequestOrigin): Promise<LedgerOutboxResponse> {
    return this.call(
      (metadata) => this.outbox.getLedgerOutbox({}, metadata),
      origin,
      OUTBOX_DEADLINE_MS,
    );
  }
}
