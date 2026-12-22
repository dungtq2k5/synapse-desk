import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AudioUploadInterceptor } from '../../common/interceptors/audio-upload.interceptor';
import { SpeechGrpcClient } from './speech-grpc.client';
import { AiLedgerGrpcClient } from './ai-ledger-grpc.client';
import { TranscriptionsController } from './transcriptions.controller';
import { TranscriptionsService } from './transcriptions.service';

@Module({
  imports: [AuthModule],
  controllers: [TranscriptionsController],
  providers: [
    AudioUploadInterceptor,
    SpeechGrpcClient,
    AiLedgerGrpcClient,
    TranscriptionsService,
  ],
})
export class TranscriptionsModule {}
