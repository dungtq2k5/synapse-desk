import { ResendWebhookOutcome } from '../../resend-inbound.service';
import { InboundOutcome } from '../../inbound-email.service';
import { ApiProperty } from '@nestjs/swagger';

/**
 * What a Resend webhook delivery is answered with: an acknowledgement and the
 * outcome, never the message.
 */
export class ResendWebhookAcknowledgementResponseDto {
  readonly received!: boolean;
  /** What became of the mail, for Resend's delivery log. */
  @ApiProperty({
    enum: [
      ...Object.values(ResendWebhookOutcome),
      ...Object.values(InboundOutcome),
    ],
  })
  readonly outcome!: ResendWebhookOutcome | InboundOutcome;
}
