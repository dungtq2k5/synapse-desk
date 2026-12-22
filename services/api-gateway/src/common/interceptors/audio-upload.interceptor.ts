import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { Observable } from 'rxjs';
import {
  TRANSCRIPTION_AUDIO_TYPES,
  TRANSCRIPTION_MAX_BYTES,
  TranscriptionErrorCode,
} from '@synapsedesk/contracts';
import { withDetails } from '../filters/client-safe-message';

/** A content type's base, lower-cased: `audio/webm;codecs=opus` → `audio/webm`. */
export function baseType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

const ALLOWED: ReadonlySet<string> = new Set(TRANSCRIPTION_AUDIO_TYPES);

const unsupported = (message: string) =>
  withDetails(new UnsupportedMediaTypeException(message), {
    code: TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED,
  });

/**
 * Reads `POST /transcriptions`' multipart body into memory: one file in the
 * `audio` field, at most `TRANSCRIPTION_MAX_BYTES`, of a type in
 * `TRANSCRIPTION_AUDIO_TYPES`, and the `surface` field beside it. Nothing is
 * written to disk.
 *
 * Refuses with 413 `AUDIO_TOO_LARGE` over the cap, 415
 * `AUDIO_TYPE_UNSUPPORTED` for a body that isn't multipart or a file of
 * another type, and 400 for a form with no `audio` or one it can't read.
 */
@Injectable()
export class AudioUploadInterceptor implements NestInterceptor {
  // multer itself rather than Nest's FileInterceptor: each refusal below needs
  // its own `details.code`.
  private readonly upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: TRANSCRIPTION_MAX_BYTES,
      files: 1,
      // `surface` only, and short.
      fields: 1,
      fieldSize: 64,
      parts: 2,
    },
    fileFilter: (_request, file, done) => {
      if (ALLOWED.has(baseType(file.mimetype))) {
        done(null, true);
      } else {
        done(
          unsupported(
            `A recording of type '${baseType(file.mimetype) || 'none'}' can't be transcribed`,
          ),
        );
      }
    },
  }).single('audio');

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();

    if (baseType(request.headers['content-type']) !== 'multipart/form-data') {
      throw unsupported('Send the recording as multipart/form-data');
    }

    await new Promise<void>((resolve, reject) => {
      this.upload(request, http.getResponse<Response>(), (error: unknown) => {
        if (error) reject(refusal(error));
        else resolve();
      });
    });

    if (!request.file) {
      throw new BadRequestException("Send the recording in the 'audio' field");
    }

    return next.handle();
  }
}

/** multer's and busboy's errors as the client should see them. */
function refusal(error: unknown): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return withDetails(
        new PayloadTooLargeException('The recording is over 1 MB'),
        { code: TranscriptionErrorCode.AUDIO_TOO_LARGE },
      );
    }
    return new BadRequestException(
      "Send one recording in the 'audio' field and the surface in 'surface'",
    );
  }
  // busboy's own: a body that isn't the multipart it claims to be.
  return new BadRequestException('The upload could not be read');
}
