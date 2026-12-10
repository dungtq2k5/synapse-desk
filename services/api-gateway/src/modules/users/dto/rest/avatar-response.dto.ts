/** @file What the avatar routes return. */

import { ApiProperty } from '@nestjs/swagger';
import type { UploadMethod } from '@synapsedesk/grpc-proto';

export class PresignAvatarResponseDto {
  uploadUrl!: string;
  /**
   * How to send the bytes to `uploadUrl`, with `uploadHeaders`: `PUT` to a
   * signed URL, or `POST` to the local Storage emulator.
   */
  uploadMethod!: UploadMethod;
  /**
   * The headers to send with the bytes, exactly as given: `Content-Type`, and
   * on a real bucket `x-goog-content-length-range`, signed into the URL so
   * Google refuses a body larger than the declared size.
   */
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  uploadHeaders!: Record<string, string>;
  objectPath!: string;
  expiresAt!: Date;
}
