import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequestContext } from '@synapsedesk/contracts';
import {
  AI_THROTTLER_TIER,
  ROUTE_THROTTLE,
} from '../../common/config/throttler.config';
import { AUTH_SCHEMES } from '../../common/config/swagger.config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import {
  ApiFilterErrors,
  ApiWrappedResponse,
} from '../../common/decorators/api-response.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AudioUploadInterceptor } from '../../common/interceptors/audio-upload.interceptor';
import { TranscribeDto } from './dto/rest/transcribe.dto';
import { TranscriptionResponseDto } from './dto/rest/transcription-response.dto';
import { TranscriptionsService } from './transcriptions.service';

/**
 * Voice input: a recording in, its words out, for the person to edit before
 * sending. Any signed-in member of an organization may dictate; the audio is
 * held in memory for the call and never stored.
 */
@ApiTags('Transcriptions')
@ApiCookieAuth(AUTH_SCHEMES.access)
@Controller('transcriptions')
// `PermissionGuard` with no `@RequirePermission`: it asserts a caller exists,
// and makes a permission added here later actually enforce.
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TranscriptionsController {
  constructor(private readonly transcriptions: TranscriptionsService) {}

  /**
   * One recording, at most 1 MB and 61 s, transcribed by speech-service.
   *
   * Errors carry `details.code` (`TranscriptionErrorCode`): 413
   * `AUDIO_TOO_LARGE`, 415 `AUDIO_TYPE_UNSUPPORTED`, 422 `NO_SPEECH` or
   * `AUDIO_UNREADABLE`, 502 `TRANSCRIPTION_FAILED`, 503 `TRANSCRIPTION_BUSY`.
   * The 429 is the throttler's own.
   */
  // Each recording holds speech-service's one slot for seconds.
  @Throttle({ [AI_THROTTLER_TIER]: ROUTE_THROTTLE.transcribe })
  @ApiOperation({
    summary: 'Transcribe a voice recording into text, for the person to edit',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: TranscribeDto })
  @ApiWrappedResponse(TranscriptionResponseDto)
  @ApiFilterErrors(['400', '401', '413', '422', '502', '503'])
  @UseInterceptors(AudioUploadInterceptor)
  @Post()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Recording transcribed')
  transcribe(
    @CurrentUser() context: RequestContext,
    @UploadedFile() audio: Express.Multer.File,
    @Body() dto: TranscribeDto,
  ): Promise<TranscriptionResponseDto> {
    return this.transcriptions.transcribe(
      audio.buffer,
      audio.mimetype,
      dto.surface,
      context,
    );
  }
}
