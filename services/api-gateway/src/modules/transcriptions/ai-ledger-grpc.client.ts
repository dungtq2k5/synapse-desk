import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import {
  AI_LEDGER_SERVICE_NAME,
  AiLedgerServiceClient,
  INGESTION_GRPC_CLIENT,
  RecordTranscriptionRequest,
  RecordTranscriptionResponse,
} from '@synapsedesk/grpc-proto';
import { systemContext } from '@synapsedesk/contracts';
import { BaseGrpcClient } from '../../common/grpc/base-grpc.client';

/**
 * Writes the `ai_transcriptions` row through ingestion-service, the ledger's
 * one writer. A system call: the ledger takes the tenant from the request,
 * and the write is the gateway's bookkeeping, not the person's request.
 */
@Injectable()
export class AiLedgerGrpcClient extends BaseGrpcClient implements OnModuleInit {
  protected readonly serviceName = 'ingestion-service';

  private ledger!: AiLedgerServiceClient;

  constructor(
    @Inject(INGESTION_GRPC_CLIENT) private readonly client: ClientGrpc,
  ) {
    super();
  }

  onModuleInit(): void {
    this.ledger = this.client.getService<AiLedgerServiceClient>(
      AI_LEDGER_SERVICE_NAME,
    );
  }

  /** Writes one transcription's row; resolves with its id once committed. */
  record(
    request: RecordTranscriptionRequest,
  ): Promise<RecordTranscriptionResponse> {
    return this.call(
      (metadata) => this.ledger.recordTranscription(request, metadata),
      systemContext(request.organizationId),
    );
  }
}
