import { FullName } from '../../../../common/decorators/full-name.decorator';
import {
  PublishedEmail,
  StrongPassword,
} from '../../../../common/decorators/published-validators.decorator';

export class RegisterDto {
  @PublishedEmail()
  readonly email!: string;

  @StrongPassword()
  readonly password!: string;

  @FullName()
  readonly fullName!: string;
}
