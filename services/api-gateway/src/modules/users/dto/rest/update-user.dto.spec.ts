import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestPhoneVerificationDto } from '../../../auth/dto/rest/otp.dto';
import { UpdateOwnProfileDto, UpdateUserDto } from './update-user.dto';

const refusals = (dto: new () => object, body: object) =>
  validateSync(plainToInstance(dto, body)).flatMap(({ constraints }) =>
    Object.values(constraints ?? {}),
  );

// The clients show these as they are, and can't check them before sending.
describe('a refusal a person reads names no field', () => {
  it.each([
    ['UpdateUserDto', UpdateUserDto],
    ['RequestPhoneVerificationDto', RequestPhoneVerificationDto],
  ])('**a phone number, %s**', (_name, dto) => {
    expect(refusals(dto, { phoneNumber: '+10000000' })).toEqual([
      'That phone number isn’t valid. Check the digits and the country code',
    ]);
    expect(refusals(dto, { phoneNumber: '+14155552671' })).toEqual([]);
  });

  it.each([
    ['UpdateUserDto', UpdateUserDto],
    ['UpdateOwnProfileDto', UpdateOwnProfileDto],
  ])('**an emoji in a name, %s**', (_name, dto) => {
    expect(refusals(dto, { fullName: 'Ada 🚀' })).toEqual([
      'A name can’t contain emoji',
    ]);
  });
});
