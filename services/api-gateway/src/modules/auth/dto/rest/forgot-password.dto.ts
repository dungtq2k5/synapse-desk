import { PublishedEmail } from '../../../../common/decorators/published-validators.decorator';

export class ForgotPasswordDto {
  @PublishedEmail()
  readonly email!: string;
}
